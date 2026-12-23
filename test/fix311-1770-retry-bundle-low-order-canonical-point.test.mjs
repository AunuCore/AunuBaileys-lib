// fix311-1770 — HB-614 addendum 25: the retry-receipt bundle
// parser refused only the all-zero point. A low-order (u=1)
// or non-canonical (bit 255 set) identity/skey passed as a
// valid bundle, suppressing the stale-registration reset and
// burning counted injection budget on the engine's refusal.
// Parser and engine ranges must agree. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'

const validKey = (fill) => new Uint8Array(32).fill(fill)
const lowOrderKey = () => {
	const key = new Uint8Array(32)
	key[0] = 1
	return key
}
const nonCanonicalKey = () => {
	const key = validKey(7)
	key[31] = 0x80
	return key
}

const bundleReceipt = (id, identity, skeyValue) => ({
	tag: 'receipt',
	attrs: { from: PEER, id, type: 'retry' },
	content: [
		// Registration 4242, against the stored session's 111.
		{ tag: 'registration', attrs: {}, content: new Uint8Array([0x10, 0x92]) },
		{
			tag: 'keys',
			attrs: {},
			content: [
				{ tag: 'type', attrs: {}, content: new Uint8Array([5]) },
				{ tag: 'identity', attrs: {}, content: identity },
				{
					tag: 'skey',
					attrs: {},
					content: [
						{ tag: 'id', attrs: {}, content: new Uint8Array([0, 0, 1]) },
						{ tag: 'value', attrs: {}, content: skeyValue },
						{ tag: 'signature', attrs: {}, content: new Uint8Array(64).fill(9) }
					]
				}
			]
		}
	]
})

const makeSvc = () => {
	const bus = new TypedBus()
	const handlers = new Map()
	let injections = 0
	let resets = 0
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async () => { injections += 1 },
		decryptFromPeer: async () => buildMessageProto({ text: 'halo' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'halo' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => { resets += 1 },
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 1,
		peerSessionInfo: async () => ({ registrationId: 111, baseKey: 'base-111' })
	}
	const store = {
		upsert: async () => {},
		get: async (chatId, id) => (chatId === PEER ? { id, chatId: PEER, from: ME, fromMe: true, content: { text: 'hi' }, timestamp: 1700000000000 } : undefined),
		getInbound: async () => undefined
	}
	const port = {
		signal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: () => {},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { store, sleep: async () => {}, now: () => 1700000000000, lockTimeoutMs: 5000 })
	svc.start()
	const inject = async (stanza) => {
		for (const h of [...(handlers.get(stanza.tag) ?? [])]) await h(stanza)
	}
	return { svc, inject, injections: () => injections, resets: () => resets }
}

for (const [label, identity, skey] of [
	['low-order identity u=1', lowOrderKey(), validKey(8)],
	['non-canonical identity (bit 255)', nonCanonicalKey(), validKey(8)],
	['low-order skey u=1', validKey(7), lowOrderKey()]
]) {
	test(`fix1770: ${label} falls through to the stale-registration reset`, async () => {
		const h = makeSvc()
		try {
			await h.inject(bundleReceipt('K1770-M', identity, skey))
			assert.equal(h.injections(), 0, 'no injection budget spent on an engine-refused bundle')
			assert.ok(h.resets() > 0, 'the stale-registration reset runs')
		} finally {
			h.svc.dispose()
		}
	})
}

test('fix1770 control: a valid bundle still injects and suppresses the reset', async () => {
	const h = makeSvc()
	try {
		await h.inject(bundleReceipt('K1770-C', validKey(7), validKey(8)))
		assert.equal(h.injections(), 1)
		assert.equal(h.resets(), 0)
	} finally {
		h.svc.dispose()
	}
})
