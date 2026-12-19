// fix1452 (HB-614 addendum 23): the bundle-injection
// budget split when a LID<->PN link was learned
// mid-series — both the 1:1 key and the group key
// flip with the canonical name, so unanswered
// bundle receipts drew five injections before the
// link and five more after it, doubling the flood
// bound per link event. The budget now reads the
// maximum across linked forms, writes canonically,
// and refunds follow the canonical key. (The
// failing baseline is the fix1384-only state: a
// single canonical key per arrival form.)

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const ME = '628111@s.whatsapp.net'
const PN_PEER = '628222@s.whatsapp.net'
const LID_PEER = '628222@lid'

const beBytes = (value, length) => {
	const bytes = Buffer.alloc(length)
	bytes.writeUIntBE(value, 0, length)
	return new Uint8Array(bytes)
}

const bundleChildren = () => [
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
			},
			{
				tag: 'prekey',
				attrs: {},
				content: [
					{ tag: 'id', attrs: {}, content: beBytes(2, 3) },
					{ tag: 'value', attrs: {}, content: new Uint8Array(32).fill(10) }
				]
			}
		]
	}
]

const makeSvc = () => {
	const bus = new TypedBus()
	const events = { budgetExhausted: [] }
	bus.on('messages.retry-bundle-budget-exhausted', (p) => events.budgetExhausted.push(p))
	const handlers = new Map()
	const sent = []
	const landed = []
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async (peerId) => {
			landed.push(peerId)
		},
		decryptFromPeer: async () => buildMessageProto({ text: 'halo' }),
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
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000 })
	svc.start()
	const inject = async (stanza) => {
		let result
		for (const h of [...(handlers.get(stanza.tag) ?? [])]) result = await h(stanza)
		return result
	}
	return { svc, events, sent, landed, identity, inject }
}

const bundleReceipt = (from, id) => ({ tag: 'receipt', attrs: { from, id, type: 'retry' }, content: bundleChildren() })

test('fix1452: a link learned mid-series does not open a second injection budget', async () => {
	const h = makeSvc()
	try {
		for (let i = 1; i <= 5; i += 1) {
			await h.inject(bundleReceipt(LID_PEER, `F1452-L${i}`))
		}
		assert.equal(h.landed.length, 5, 'five LID-form injections land')

		h.identity.link(PN_PEER, LID_PEER)
		for (let i = 1; i <= 3; i += 1) {
			await h.inject(bundleReceipt(PN_PEER, `F1452-P${i}`))
		}
		assert.equal(h.landed.length, 5, 'no further injection: the PN form reads the spent budget')
		assert.deepEqual(h.events.budgetExhausted.map((e) => e.peerId), ['628222'], 'the exhaustion announces once, under the canonical name')
	} finally {
		h.svc.dispose()
	}
})

test('fix1452: a refund after the link returns the unit to the canonical budget', async () => {
	const h = makeSvc()
	try {
		for (let i = 1; i <= 4; i += 1) {
			await h.inject(bundleReceipt(LID_PEER, `F1452-R${i}`))
		}
		assert.equal(h.landed.length, 4, 'four counted injections stand')

		h.identity.link(PN_PEER, LID_PEER)
		await h.svc.send(PN_PEER, { text: 'tersimpan' }, { messageId: 'F1452-B1' })
		await h.inject(bundleReceipt(PN_PEER, 'F1452-B1'))
		assert.equal(h.landed.length, 5, 'the answered receipt injects its bundle')
		assert.ok(
			h.sent.some((n) => n.tag === 'message' && n.attrs?.id === 'F1452-B1' && n.attrs?.to === PN_PEER),
			'the re-send the injection enabled left'
		)

		await h.inject(bundleReceipt(PN_PEER, 'F1452-U1'))
		assert.equal(h.landed.length, 6, 'the refunded unit admits one more counted injection')
		await h.inject(bundleReceipt(PN_PEER, 'F1452-U2'))
		assert.equal(h.landed.length, 6, 'and the budget is spent again')
	} finally {
		h.svc.dispose()
	}
})
