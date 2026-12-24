// fix2090 (HB-676 addendum 237): the delivery-receipt handoff
// judgement accepted any object ack, including a record stating
// the receipt was not taken ({acknowledged:false}, or a
// non-empty error field) — the dedup mark locked for a receipt
// that never left, so no redelivery re-receipted. Those
// definitive fields now take the onFailed path on both arms
// like false/null; void, acknowledged and empty-error records
// stay lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'

const makeSvc = (sendNode) => {
	const bus = new TypedBus()
	const events = { receiptFailed: [], sent: [] }
	bus.on('messages.receipt-failed', (p) => events.receiptFailed.push(p))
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
		sendNode: (node) => {
			events.sent.push(node)
			return sendNode(node)
		},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => { handlers.get(tag).delete(handler) }
		},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000 })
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

for (const [label, ack] of [['sync acknowledged-false', () => ({ acknowledged: false })], ['sync error-record', () => ({ error: 'disk full', changes: 0 })], ['async acknowledged-false', async () => ({ acknowledged: false })], ['async error-record', async () => ({ error: 'disk full' })]]) {
	test(`fix2090: receipt handoff ack ${label} fails observably and redelivery re-receipts`, async () => {
		const h = makeSvc(ack)
		await h.inject(stanza('R1'))
		assert.equal(receipts(h.events), 1)
		assert.equal(h.events.receiptFailed.length, 1, 'receipt-failed announced for the refused handoff')
		await h.inject(stanza('R1'))
		assert.equal(receipts(h.events), 2, 'the dedup mark was not locked; redelivery re-receipts')
		h.svc.dispose()
	})
}

for (const [label, ack] of [['void', () => {}], ['acknowledged-true', () => ({ acknowledged: true })], ['empty-error', () => ({ error: '' })]]) {
	test(`fix2090 control: receipt ack ${label} confirms with no failure verdict`, async () => {
		const h = makeSvc(ack)
		await h.inject(stanza('C1'))
		assert.equal(receipts(h.events), 1)
		assert.equal(h.events.receiptFailed.length, 0)
		h.svc.dispose()
	})
}
