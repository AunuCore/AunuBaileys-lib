// fix1838 (HB-614 addendum 26): injectRetryBundle answered
// "bundle landed" on any processPeerBundle resolution — a
// provider answering false/null (the definitive refusal ack)
// was counted as injected, so a re-send failing no-session
// surfaced 'messages.receipt-failed' instead of
// 'messages.retry-unresolvable' and the injection budget was
// never refunded. A false/null ack is now an injection
// failure; a void ack stays lawful.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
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

const makeSvc = (processPeerBundle) => {
	const handlers = new Map()
	const state = { failEncrypt: false, injections: 0 }
	const signal = {
		encryptForPeer: async (_peer, plaintext) => {
			if (state.failEncrypt) throw new SignalError('no-session', 'no session for peer')
			return { kind: 'pkmsg', body: plaintext }
		},
		decryptFromPeer: async () => buildOutgoing({ text: 'balasan' }).protoBytes,
		processPeerBundle: async (peerId, bundle) => {
			state.injections += 1
			return processPeerBundle(peerId, bundle)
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
	const events = { unresolvable: [], receiptFailed: [] }
	bus.on('messages.retry-unresolvable', (e) => events.unresolvable.push(e))
	bus.on('messages.receipt-failed', (e) => events.receiptFailed.push(e))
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

const retryReceiptWithBundle = (id) => ({
	tag: 'receipt',
	attrs: { from: PEER, id, type: 'retry' },
	content: [
		{ tag: 'registration', attrs: {}, content: beBytes(4242, 4) },
		{
			tag: 'keys',
			attrs: {},
			content: [
				{ tag: 'type', attrs: {}, content: new Uint8Array([5]) },
				{ tag: 'identity', attrs: {}, content: new Uint8Array(32).fill(7) },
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

for (const [label, ack] of [['false', false], ['null', null]]) {
	test(`fix1838: processPeerBundle ack ${label} is an injection failure (retry-unresolvable)`, async () => {
		const h = makeSvc(async () => ack)
		const sent = await h.svc.send(PEER, { text: 'tersimpan' })
		h.state.failEncrypt = true
		h.inject(retryReceiptWithBundle(sent.id))
		await waitFor(() => h.events.unresolvable.length + h.events.receiptFailed.length > 0, 'the retry verdict')
		assert.equal(h.state.injections, 1)
		assert.equal(h.events.unresolvable.length, 1, 'no landed bundle + no session = unresolvable')
		assert.equal(h.events.receiptFailed.length, 0)
		h.svc.dispose()
	})
}

test('fix1838 control: a void injection ack counts as landed (receipt-failed on no-session)', async () => {
	const h = makeSvc(async () => {})
	const sent = await h.svc.send(PEER, { text: 'tersimpan' })
	h.state.failEncrypt = true
	h.inject(retryReceiptWithBundle(sent.id))
	await waitFor(() => h.events.unresolvable.length + h.events.receiptFailed.length > 0, 'the retry verdict')
	assert.equal(h.state.injections, 1)
	assert.equal(h.events.unresolvable.length, 0)
	assert.equal(h.events.receiptFailed.length, 1)
	h.svc.dispose()
})
