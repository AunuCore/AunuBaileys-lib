// fix330-fix1378 — HB-795 addendum 80 (batch 3.0.30 item 11):
// the receipt canonical spelling kept the verbatim server,
// so one member stated plain and hosted in one stanza
// earned two receipts, and a 1:1 media-retry emitted a
// plain chatId beside a hosted participant for the same
// peer. The canonical receipt spelling now folds the
// hosted class for its emit and dedupe keys.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const GROUP = '120363000@g.us'
const settle = () => new Promise((resolve) => setTimeout(resolve, 40))

const makeService = () => {
	const bus = new TypedBus()
	const receiptUpdates = []
	const mediaUpdates = []
	bus.on('message-receipt.update', (p) => receiptUpdates.push(p))
	bus.on('messages.media-update', (p) => mediaUpdates.push(p))
	const handlers = new Map()
	const port = {
		signal: {
			encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
			encryptForGroup: async () => new Uint8Array([1]),
			createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
			processPeerBundle: async () => {},
			decryptFromPeer: async () => new Uint8Array([1]),
			decryptFromGroup: async () => new Uint8Array([1]),
			processGroupDistribution: async () => {},
			resetPeer: async () => {},
			ownPreKeyBundle: async () => ({}),
			identityKeyPair: async () => ({}),
			registrationId: async () => 1,
			peerSessionInfo: async () => undefined
		},
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: () => {},
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) {
				handlers.set(tag, new Set())
			}

			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: '628111@s.whatsapp.net' } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000 })
	svc.start()
	const inject = (node) => {
		for (const handler of [...(handlers.get(node.tag) ?? [])]) {
			handler(node)
		}
	}
	return { svc, receiptUpdates, mediaUpdates, inject }
}

test('fix1378: one member stated plain and hosted earns one receipt', async () => {
	const h = makeService()
	try {
		const entries = [
			{ tag: 'participant', attrs: { key: '628222@s.whatsapp.net', message_id: 'M1' }, content: [] },
			{ tag: 'participant', attrs: { key: '628222@hosted', message_id: 'M1' }, content: [] },
			{ tag: 'participant', attrs: { key: '628333@hosted.lid', message_id: 'M1' }, content: [] },
			{ tag: 'participant', attrs: { key: '628333@lid', message_id: 'M1' }, content: [] }
		]
		h.inject({ tag: 'receipt', attrs: { from: GROUP, id: 'R1378', type: 'read' }, content: [{ tag: 'participants', attrs: {}, content: entries }] })
		await settle()
		assert.equal(h.receiptUpdates.length, 1)
		assert.deepEqual(
			h.receiptUpdates[0].receipts.map((receipt) => receipt.participant),
			['628222@s.whatsapp.net', '628333@lid'],
			'each member receipts once, under the folded class spelling'
		)
	} finally {
		h.svc.dispose()
	}
})

test('fix1378: a 1:1 media-retry names one peer in chatId and participant', async () => {
	const h = makeService()
	try {
		h.inject({
			tag: 'receipt',
			attrs: { from: '628222@s.whatsapp.net', id: 'MR1', type: 'mediaretry', participant: '628222@hosted' },
			content: [{ tag: 'rmr', attrs: { direct_path: '/v/path' }, content: new Uint8Array([1]) }]
		})
		await settle()
		assert.equal(h.mediaUpdates.length, 1)
		assert.equal(h.mediaUpdates[0].updates[0].chatId, '628222@s.whatsapp.net')
		assert.equal(h.mediaUpdates[0].updates[0].participant, '628222@s.whatsapp.net', 'the participant folds onto the chat peer')
	} finally {
		h.svc.dispose()
	}
})

test('fix1378: a hosted 1:1 receipt emits the folded chat and participant', async () => {
	const h = makeService()
	try {
		h.inject({ tag: 'receipt', attrs: { from: '628222@hosted', id: 'R2', type: 'read', participant: '628222@hosted' }, content: [] })
		await settle()
		assert.equal(h.receiptUpdates.length, 1)
		assert.equal(h.receiptUpdates[0].receipts[0].chatId, '628222@s.whatsapp.net')
		assert.equal(h.receiptUpdates[0].receipts[0].participant, '628222@s.whatsapp.net')
	} finally {
		h.svc.dispose()
	}
})

test('fix1378 control: distinct members and distinct messages still receipt separately', async () => {
	const h = makeService()
	try {
		const entries = [
			{ tag: 'participant', attrs: { key: '628222@s.whatsapp.net', message_id: 'M1' }, content: [] },
			{ tag: 'participant', attrs: { key: '628222@hosted', message_id: 'M2' }, content: [] },
			{ tag: 'participant', attrs: { key: '628333@s.whatsapp.net', message_id: 'M1' }, content: [] }
		]
		h.inject({ tag: 'receipt', attrs: { from: GROUP, id: 'R3', type: 'read' }, content: [{ tag: 'participants', attrs: {}, content: entries }] })
		await settle()
		assert.equal(h.receiptUpdates[0].receipts.length, 3, 'the dedupe key is message+member, folded')
	} finally {
		h.svc.dispose()
	}
})
