// fix1981 (HB-676 addendum 203): the delivery-receipt handoff
// judgement refused only false/null, so a primitive or array
// ack locked the receipt dedup mark for a receipt the port
// never took. A primitive/array ack now takes the onFailed
// path on both arms; void/object acks stay lawful. Offline.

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

for (const [label, ack] of [['sync zero', () => 0], ['sync err-string', () => 'ERR'], ['sync true', () => true], ['sync array', () => []], ['async zero', async () => 0]]) {
	test(`fix1981: receipt handoff ack ${label} fails observably and redelivery re-receipts`, async () => {
		const h = makeSvc(ack)
		await h.inject(stanza('R1'))
		assert.equal(receipts(h.events), 1)
		assert.equal(h.events.receiptFailed.length, 1, 'receipt-failed announced for the refused handoff')
		await h.inject(stanza('R1'))
		assert.equal(receipts(h.events), 2, 'the dedup mark was not locked; redelivery re-receipts')
		h.svc.dispose()
	})
}

test('fix1981 control: a void receipt ack confirms with no failure verdict', async () => {
	const h = makeSvc(() => {})
	await h.inject(stanza('C1'))
	assert.equal(receipts(h.events), 1)
	assert.equal(h.events.receiptFailed.length, 0)
	h.svc.dispose()
})

test('fix1981 control: an object receipt ack confirms with no failure verdict', async () => {
	const h = makeSvc(() => ({}))
	await h.inject(stanza('C2'))
	assert.equal(receipts(h.events), 1)
	assert.equal(h.events.receiptFailed.length, 0)
	h.svc.dispose()
})
