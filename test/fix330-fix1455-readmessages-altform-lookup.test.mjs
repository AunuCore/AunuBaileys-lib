// fix1455 (HB-549 addendum 19): readMessages looked
// the store up under one address form only — an
// inbound record committed under the LID form it
// arrived in was invisible to a read by the linked
// PN form, so no read receipt left and the peer saw
// the message stay unread. The lookup now consults
// every address form of the bound chat, like the
// retry-receipt lookup; the receipt stays addressed
// to the bound canonical form.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const ME = '628111@s.whatsapp.net'
const PN_PEER = '628222@s.whatsapp.net'
const LID_PEER = '628222@lid'

const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (predicate, label) => {
	for (let i = 0; i < 200; i += 1) {
		if (predicate()) return
		await settle(10)
	}
	throw new Error(`timed out waiting for ${label}`)
}

const makeSvc = (store) => {
	const bus = new TypedBus()
	const events = { upserts: [] }
	bus.on('messages.upsert', (p) => events.upserts.push(p))
	const handlers = new Map()
	const sent = []
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'baca aku' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'halo' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined
	}
	const identity = new IdentityMap()
	const port = {
		signal,
		identity,
		sendNode: (n) => {
			sent.push(n)
		},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000, ...(store !== undefined ? { store } : {}) })
	svc.start()
	const inject = async (stanza) => {
		let result
		for (const h of [...(handlers.get(stanza.tag) ?? [])]) result = await h(stanza)
		return result
	}
	return { svc, events, sent, identity, inject }
}

const inbound = (from, id) => ({
	tag: 'message',
	attrs: { from, id, type: 'text' },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9]) }]
})
const readReceipts = (sent) => sent.filter((n) => n.tag === 'receipt' && n.attrs?.type === 'read')

test('fix1455: a record committed under the LID form answers a read by the linked PN form', async () => {
	const h = makeSvc()
	try {
		await h.inject(inbound(LID_PEER, 'F1455-1'))
		await waitFor(() => h.events.upserts.length === 1, 'the inbound message commits')

		h.identity.link(PN_PEER, LID_PEER)
		const sentCount = h.svc.readMessages(PN_PEER, ['F1455-1'])
		assert.equal(sentCount, 1, 'the PN-form read finds the LID-form record')
		assert.equal(readReceipts(h.sent).length, 1, 'one read receipt leaves')
		assert.equal(readReceipts(h.sent)[0].attrs.to, PN_PEER, 'the receipt is addressed to the bound canonical form')
		assert.equal(readReceipts(h.sent)[0].attrs.id, 'F1455-1')
	} finally {
		h.svc.dispose()
	}
})

test('fix1455: the arrival form still answers, and an unknown id stays unreceipted (control)', async () => {
	const h = makeSvc()
	try {
		await h.inject(inbound(LID_PEER, 'F1455-C1'))
		await waitFor(() => h.events.upserts.length === 1, 'the inbound message commits')

		assert.equal(h.svc.readMessages(LID_PEER, ['F1455-C1', 'F1455-MISSING']), 1, 'only the committed id is receipted')
		assert.equal(readReceipts(h.sent).length, 1)
		assert.equal(h.svc.readMessages(PN_PEER, ['F1455-MISSING']), 0, 'an unknown id under the unlinked form receipts nothing')
	} finally {
		h.svc.dispose()
	}
})

test('fix1455: an async store answers the linked-form read on the settled path', async () => {
	const inner = new MemoryMessageStore()
	const asyncStore = {
		upsert: (chatId, message) => inner.upsert(chatId, message),
		get: async (chatId, id) => inner.get(chatId, id),
		getInbound: async (chatId, id) => inner.getInbound(chatId, id)
	}
	const h = makeSvc(asyncStore)
	try {
		await h.inject(inbound(LID_PEER, 'F1455-A1'))
		await waitFor(() => h.events.upserts.length === 1, 'the inbound message commits')

		h.identity.link(PN_PEER, LID_PEER)
		const sentCount = await h.svc.readMessages(PN_PEER, ['F1455-A1'])
		assert.equal(sentCount, 1, 'the async PN-form read finds the LID-form record')
		assert.equal(readReceipts(h.sent).length, 1)
		assert.equal(readReceipts(h.sent)[0].attrs.to, PN_PEER)
	} finally {
		h.svc.dispose()
	}
})
