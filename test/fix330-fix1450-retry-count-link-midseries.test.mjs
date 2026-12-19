// fix1450 (HB-1045 addendum 6): the answering side's
// re-send cap split when a LID<->PN link was learned
// mid-series — receipts before the link spent the
// budget under the `lid-` name and receipts after it
// opened a second budget under the PN name (ten
// re-sends against a five-unit cap), and the HB-905
// base-key snapshot split the same way, so the
// stuck-ratchet reset never fired. The charge now
// reads the maximum across linked names, writes the
// canonical key, and the snapshot follows it.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PN_PEER = '628222@s.whatsapp.net'
const LID_PEER = '628222@lid'

const makeSvc = () => {
	const bus = new TypedBus()
	const events = { retryNotFound: [] }
	bus.on('messages.retry-not-found', (p) => events.retryNotFound.push(p))
	const handlers = new Map()
	const sent = []
	const resetPeerIds = []
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'halo' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'halo' }),
		processGroupDistribution: async () => {},
		resetPeer: async (peerId) => {
			resetPeerIds.push(peerId)
		},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 4242,
		peerSessionInfo: async () => ({ registrationId: 4242, baseKey: 'stuck-base-key' })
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
		creds: () => ({ me: { id: SELF } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000 })
	svc.start()
	const inject = async (stanza) => {
		let result
		for (const h of [...(handlers.get(stanza.tag) ?? [])]) result = await h(stanza)
		return result
	}
	return { svc, events, sent, resetPeerIds, identity, inject }
}

const retryReceipt = (from, id) => ({ tag: 'receipt', attrs: { from, id, type: 'retry' } })
const framesFor = (sent, id) => sent.filter((n) => n.tag === 'message' && n.attrs?.id === id)

test('fix1450: a link learned mid-series does not open a second re-send budget', async () => {
	const h = makeSvc()
	try {
		await h.svc.send(LID_PEER, { text: 'tersimpan' }, { messageId: 'F1450-1', allowLidWhenPnUnknown: true })
		assert.equal(framesFor(h.sent, 'F1450-1').length, 1, 'the original send left')

		for (let i = 0; i < 5; i += 1) {
			await h.inject(retryReceipt(LID_PEER, 'F1450-1'))
		}
		assert.equal(framesFor(h.sent, 'F1450-1').length, 6, 'five re-sends answer the LID-form receipts')

		h.identity.link(PN_PEER, LID_PEER)
		for (let i = 0; i < 3; i += 1) {
			await h.inject(retryReceipt(PN_PEER, 'F1450-1'))
		}
		assert.equal(framesFor(h.sent, 'F1450-1').length, 6, 'no further re-send: the PN form reads the spent budget')
		const limits = h.events.retryNotFound.filter((e) => e.reason === 'retry-limit')
		assert.equal(limits.length, 3, 'each PN-form receipt answers retry-limit')
	} finally {
		h.svc.dispose()
	}
})

test('fix1450: the base-key snapshot follows the canonical key across the link', async () => {
	const h = makeSvc()
	try {
		await h.svc.send(LID_PEER, { text: 'tersimpan' }, { messageId: 'F1450-2', allowLidWhenPnUnknown: true })
		for (let i = 0; i < 5; i += 1) {
			await h.inject(retryReceipt(LID_PEER, 'F1450-2'))
		}
		h.identity.link(PN_PEER, LID_PEER)
		await h.inject(retryReceipt(PN_PEER, 'F1450-2'))
		assert.ok(
			h.resetPeerIds.includes('lid-628222.0'),
			`the stuck session resets at the limit from the pre-link snapshot, saw ${JSON.stringify(h.resetPeerIds)}`
		)
	} finally {
		h.svc.dispose()
	}
})

test('fix1450 control: a peer linked from the start caps at five across both forms', async () => {
	const h = makeSvc()
	try {
		h.identity.link(PN_PEER, LID_PEER)
		await h.svc.send(PN_PEER, { text: 'tersimpan' }, { messageId: 'F1450-C1' })
		for (let i = 0; i < 3; i += 1) {
			await h.inject(retryReceipt(LID_PEER, 'F1450-C1'))
		}
		for (let i = 0; i < 3; i += 1) {
			await h.inject(retryReceipt(PN_PEER, 'F1450-C1'))
		}
		assert.equal(framesFor(h.sent, 'F1450-C1').length, 6, 'five re-sends total across the forms')
	} finally {
		h.svc.dispose()
	}
})
