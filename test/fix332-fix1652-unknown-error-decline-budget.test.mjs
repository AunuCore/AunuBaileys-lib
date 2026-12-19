// fix332-fix1652 — batch 3.0.32 item 84 (HB-609 addendum 144,
// run-3080): a raw provider throw classified
// messages/unknown-error completed normally on its first
// failure — the stanza was acked away uncommitted with no
// decline budget, no dead letter and no recovery receipt,
// while the classified transient verdicts beside it
// declined for redelivery. The unclassified verdict now
// spends the same bounded transient-infra decline budget
// (it stays a non-strike verdict: the session is never
// blamed). Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ACK_DECLINED } from '../dist/esm/client/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'
const GROUP = '120363000000000000@g.us'
const err = (suffix, message) => new SignalError(suffix, message ?? suffix, {})

const validBundle = {
	ownPreKeyBundle: async () => ({
		signedPreKey: { keyId: 11, keyPair: { publicKey: new Uint8Array(32).fill(3) }, signature: new Uint8Array(64).fill(5) },
		preKeys: [{ keyId: 12, keyPair: { publicKey: new Uint8Array(32).fill(4) } }]
	}),
	identityKeyPair: async () => ({ publicKey: new Uint8Array(32).fill(2) }),
	registrationId: async () => 42
}

const baseSignal = (over) => ({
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
	peerSessionInfo: async () => undefined,
	...over
})

const makeSvc = (signal) => {
	const bus = new TypedBus()
	const events = { upserts: [], decryptFailure: [], escalation: [], deadLetter: [] }
	bus.on('messages.upsert', (p) => events.upserts.push(p))
	bus.on('messages.decrypt-failure', (p) => events.decryptFailure.push(p))
	bus.on('messages.decrypt-failure-escalation', (p) => events.escalation.push(p))
	bus.on('messages.dead-letter', (p) => events.deadLetter.push(p))
	const handlers = new Map()
	const sent = []
	const port = {
		signal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: (n) => { sent.push(n) },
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
	return { svc, events, sent, inject }
}

const msgStanza = (id, content, from = PEER) => ({ tag: 'message', attrs: { from, id, type: 'text' }, content })
const groupStanza = (id, content, participant = PEER) => ({ tag: 'message', attrs: { from: GROUP, participant, id, type: 'text' }, content })
const enc = (type, body) => ({ tag: 'enc', attrs: { type }, content: body })
const ackOf = (result) => (result === ACK_DECLINED ? 'DECLINED' : 'ACKED')
const retryReceipts = (sent) => sent.filter((n) => n.tag === 'receipt' && n.attrs?.type === 'retry')
const deliveryReceipts = (sent) => sent.filter((n) => n.tag === 'receipt' && n.attrs?.type !== 'retry')

test('fix1652: a one-shot raw provider throw declines, and the redelivery lands', async () => {
	let calls = 0
	const h = makeSvc(baseSignal({
		...validBundle,
		decryptFromPeer: async () => {
			calls += 1
			if (calls === 1) throw new Error('host store hiccup')
			return buildMessageProto({ text: 'halo' })
		}
	}))
	try {
		const first = ackOf(await h.inject(msgStanza('F1652-A', [enc('msg', new Uint8Array([9]))])))
		assert.equal(first, 'DECLINED', 'the unclassified failure must decline for redelivery, not ack away')
		const second = ackOf(await h.inject(msgStanza('F1652-A', [enc('msg', new Uint8Array([9]))])))
		assert.equal(second, 'ACKED')
		assert.equal(h.events.upserts.length, 1)
		assert.equal(h.events.escalation.length, 0, 'unknown-error stays a non-strike verdict')
	} finally {
		h.svc.dispose()
	}
})

test('fix1652: repeated raw throws spend the budget to a dead letter and recovery receipt', async () => {
	const h = makeSvc(baseSignal({
		...validBundle,
		decryptFromPeer: async () => { throw new Error('host store hiccup') }
	}))
	try {
		const acks = []
		for (let i = 0; i < 3; i++) acks.push(ackOf(await h.inject(msgStanza('F1652-B', [enc('msg', new Uint8Array([9]))]))))
		assert.deepEqual(acks, ['DECLINED', 'DECLINED', 'ACKED'])
		assert.equal(h.svc.deadLetters().length, 1)
		assert.equal(retryReceipts(h.sent).length, 1)
	} finally {
		h.svc.dispose()
	}
})

test('fix1652: a group raw throw declines the same way', async () => {
	const h = makeSvc(baseSignal({
		...validBundle,
		decryptFromGroup: async () => { throw new Error('host store hiccup') }
	}))
	try {
		const ack = ackOf(await h.inject(groupStanza('F1652-C', [enc('skmsg', new Uint8Array([9]))])))
		assert.equal(ack, 'DECLINED')
	} finally {
		h.svc.dispose()
	}
})

test('fix1652 control: classified store-failed keeps its decline budget', async () => {
	const h = makeSvc(baseSignal({
		...validBundle,
		decryptFromPeer: async () => { throw err('store-failed', 'failed to store the session record') }
	}))
	try {
		const acks = []
		for (let i = 0; i < 3; i++) acks.push(ackOf(await h.inject(msgStanza('F1652-D', [enc('msg', new Uint8Array([9]))]))))
		assert.deepEqual(acks, ['DECLINED', 'DECLINED', 'ACKED'])
		assert.equal(h.svc.deadLetters().length, 1)
	} finally {
		h.svc.dispose()
	}
})

test('fix1652 control: a healthy decrypt still upserts and receipts', async () => {
	const h = makeSvc(baseSignal({ ...validBundle }))
	try {
		const ack = ackOf(await h.inject(msgStanza('F1652-E', [enc('msg', new Uint8Array([9]))])))
		assert.equal(ack, 'ACKED')
		assert.equal(h.events.upserts.length, 1)
		assert.equal(deliveryReceipts(h.sent).length, 1)
	} finally {
		h.svc.dispose()
	}
})

test('fix1652 control: deterministic invalid-ciphertext still acks away at once', async () => {
	const h = makeSvc(baseSignal({
		...validBundle,
		decryptFromPeer: async () => { throw err('invalid-ciphertext', 'the ciphertext body is malformed') }
	}))
	try {
		const ack = ackOf(await h.inject(msgStanza('F1652-F', [enc('msg', new Uint8Array([9]))])))
		assert.equal(ack, 'ACKED')
		assert.equal(retryReceipts(h.sent).length, 0)
	} finally {
		h.svc.dispose()
	}
})
