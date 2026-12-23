// fix1840 (HB-982 addendum 215): the retry-bundle <keys>
// child cap (64) counted identical copies — a <type> plus 63
// copies of one <identity> filled the cap and the valid
// <skey> behind them was never read, so no bundle was built
// and processPeerBundle never ran, although the examined
// budget (128) reached the skey. Identical bundle children
// now dedupe during collection; the cap counts distinct
// material under the same examined budget.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'

const waitFor = async (predicate, label) => {
	for (let attempt = 0; attempt < 200; attempt++) {
		if (predicate()) return
		await new Promise((resolve) => setTimeout(resolve, 5))
	}
	throw new Error(`timed out waiting for ${label}`)
}

const makeSvc = () => {
	const handlers = new Map()
	const state = { injections: 0 }
	const signal = {
		encryptForPeer: async (_peer, plaintext) => ({ kind: 'pkmsg', body: plaintext }),
		decryptFromPeer: async () => buildOutgoing({ text: 'balasan' }).protoBytes,
		processPeerBundle: async () => {
			state.injections += 1
		},
		ownPreKeyBundle: async () => ({
			registrationId: 1,
			identityKey: new Uint8Array([1]),
			signedPreKey: { keyId: 1, publicKey: new Uint8Array([2]), signature: new Uint8Array([3]) },
			preKey: { keyId: 1, publicKey: new Uint8Array([4]) }
		}),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 1 }),
		rotateGroupSession: async () => ({ distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 2 }),
		processGroupDistribution: async () => {},
		encryptForGroup: async (_group, plaintext) => plaintext,
		decryptFromGroup: async () => buildOutgoing({ text: 'grup' }).protoBytes,
		resetPeer: async () => {},
		peerSessionInfo: async () => ({ registrationId: 4242, baseKey: 'base-key' }),
		identityKeyPair: async () => {
			const out = new Uint8Array(33)
			out[0] = 5
			out.fill(12, 1)
			return { publicKey: out, privateKey: new Uint8Array(32).fill(13) }
		},
		registrationId: async () => 4242
	}
	const port = {
		signal,
		identity: new IdentityMap(),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		state: () => 'registered',
		creds: () => ({ me: { id: SELF } }),
		query: async () => {
			throw new Error('query is not used by these tests')
		},
		sendNode: () => {}
	}
	const bus = new TypedBus()
	const events = { notFound: [] }
	bus.on('messages.retry-not-found', (e) => events.notFound.push(e))
	const svc = new MessagesService(port, bus, { sleep: async () => {} })
	svc.start()
	const inject = (node) => {
		for (const handler of [...(handlers.get(node.tag) ?? [])]) handler(node)
	}
	return { svc, events, state, inject }
}

const beBytes = (value, length) => {
	const bytes = Buffer.alloc(length)
	bytes.writeUIntBE(value, 0, length)
	return new Uint8Array(bytes)
}

const retryReceipt = (id, identityCopies) => ({
	tag: 'receipt',
	attrs: { from: PEER, id, type: 'retry' },
	content: [
		{ tag: 'registration', attrs: {}, content: beBytes(4242, 4) },
		{
			tag: 'keys',
			attrs: {},
			content: [
				{ tag: 'type', attrs: {}, content: new Uint8Array([5]) },
				...Array.from({ length: identityCopies }, () => ({
					tag: 'identity',
					attrs: {},
					content: new Uint8Array(32).fill(7)
				})),
				{
					tag: 'skey',
					attrs: {},
					content: [
						{ tag: 'id', attrs: {}, content: beBytes(1, 3) },
						{ tag: 'value', attrs: {}, content: new Uint8Array(32).fill(8) },
						{ tag: 'signature', attrs: {}, content: new Uint8Array(64).fill(9) }
					]
				}
			]
		}
	]
})

test('fix1840: 63 identical <identity> copies do not shadow the <skey> behind them', async () => {
	const h = makeSvc()
	h.inject(retryReceipt('UNKNOWN-63', 63))
	await waitFor(() => h.events.notFound.length > 0, 'the not-in-store verdict')
	assert.equal(h.state.injections, 1, 'the bundle was built and injected')
	h.svc.dispose()
})

test('fix1840 control: 62 copies inject as before', async () => {
	const h = makeSvc()
	h.inject(retryReceipt('UNKNOWN-62', 62))
	await waitFor(() => h.events.notFound.length > 0, 'the not-in-store verdict')
	assert.equal(h.state.injections, 1)
	h.svc.dispose()
})
