// fix1836 (HB-1015 addendum 48): a host message store whose
// upsert answered false/null (the definitive "not written"
// ack) was treated as a landed commit — the stanza was
// announced and delivery-receipted with no record stored and
// no commit-failed verdict, breaking decrypt -> commit ->
// receipt. A false/null ack now enters the commit-failure
// path; a void ack stays lawful.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'

const makeSvc = (upsert) => {
	const bus = new TypedBus()
	const events = { upserts: [], commitFailed: [], sent: [] }
	bus.on('messages.upsert', (p) => events.upserts.push(p))
	bus.on('messages.commit-failed', (p) => events.commitFailed.push(p))
	const handlers = new Map()
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'halo' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'halo' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 1,
		peerSessionInfo: async () => undefined
	}
	const port = {
		signal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: (node) => events.sent.push(node),
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: ME } })
	}
	const store = { upsert, get: async () => undefined }
	const svc = new MessagesService(port, bus, { store, sleep: async () => {}, now: () => 1700000000000 })
	svc.start()
	const inject = async (stanza) => {
		for (const h of [...(handlers.get(stanza.tag) ?? [])]) await h(stanza)
		await new Promise((resolve) => setTimeout(resolve, 10))
	}
	return { svc, events, inject }
}

const stanza = (id) => ({
	tag: 'message',
	attrs: { from: PEER, id, type: 'text' },
	content: [{ tag: 'enc', attrs: { type: 'msg' }, content: new Uint8Array([7]) }]
})
const receipts = (events) => events.sent.filter((node) => node.tag === 'receipt').length

for (const [label, ack] of [['false', false], ['null', null]]) {
	test(`fix1836: upsert ack ${label} is a commit failure, no receipt, no announce`, async () => {
		let upserts = 0
		const h = makeSvc(async () => {
			upserts += 1
			return ack
		})
		await h.inject(stanza(`A-${label}`))
		assert.equal(upserts, 1)
		assert.equal(h.events.commitFailed.length, 1, 'commit-failed announced')
		assert.equal(receipts(h.events), 0, 'no delivery receipt for an uncommitted record')
		assert.equal(h.events.upserts.length, 0, 'nothing announced as stored')
		h.svc.dispose()
	})
}

test('fix1836 control: a void upsert ack commits, announces and receipts', async () => {
	const stored = []
	const h = makeSvc(async (_chatId, message) => {
		stored.push(message.id)
	})
	await h.inject(stanza('C1'))
	assert.deepEqual(stored, ['C1'])
	assert.equal(h.events.commitFailed.length, 0)
	assert.equal(receipts(h.events), 1)
	assert.equal(h.events.upserts.length, 1)
	h.svc.dispose()
})
