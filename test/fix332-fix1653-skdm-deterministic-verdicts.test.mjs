// fix332-fix1653 — batch 3.0.32 item 85 (HB-736 addendum 3,
// run-3080): the SKDM branch recognised only
// distribution-stale and distribution-mismatch as
// deterministic (fix1362). signal/invalid-distribution and
// signal/invalid-group-id — verdicts the same bytes can
// never heal — fell into the transient path and
// decline-looped: decline, redelivery replayed, recovery
// receipt, the same distribution refused again. Both codes
// now take the recorded ack-away with one dead letter.
// Fully offline.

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

const distProto = () => buildMessageProto({ senderKeyDistribution: { groupId: GROUP, distribution: new Uint8Array([7, 7, 7]) } })

const baseSignal = (over) => ({
	encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
	encryptForGroup: async () => new Uint8Array([1]),
	createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
	processPeerBundle: async () => {},
	decryptFromPeer: async () => distProto(),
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
	const events = { upserts: [], decryptFailure: [], deadLetter: [] }
	bus.on('messages.upsert', (p) => events.upserts.push(p))
	bus.on('messages.decrypt-failure', (p) => events.decryptFailure.push(p))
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

const msgStanza = (id) => ({ tag: 'message', attrs: { from: PEER, id, type: 'text' }, content: [{ tag: 'enc', attrs: { type: 'msg' }, content: new Uint8Array([9]) }] })
const ackOf = (result) => (result === ACK_DECLINED ? 'DECLINED' : 'ACKED')
const deliveryReceipts = (sent) => sent.filter((n) => n.tag === 'receipt' && n.attrs?.type !== 'retry')

const runCycle = async (distCode, id) => {
	let distCalls = 0
	let decryptCalls = 0
	const h = makeSvc(baseSignal({
		...validBundle,
		decryptFromPeer: async () => {
			decryptCalls += 1
			if (decryptCalls % 2 === 0) throw err('replayed-message', 'the message key was already used')
			return distProto()
		},
		processGroupDistribution: async () => {
			distCalls += 1
			throw err(distCode, `distribution refused: ${distCode}`)
		}
	}))
	try {
		const acks = []
		for (let i = 0; i < 4; i++) acks.push(ackOf(await h.inject(msgStanza(id))))
		return { acks, distCalls, deadLetters: h.svc.deadLetters().length, h }
	} finally {
		h.svc.dispose()
	}
}

test('fix1653: invalid-distribution acks away recorded once instead of decline-looping', async () => {
	const { acks, distCalls, deadLetters } = await runCycle('invalid-distribution', 'F1653-A')
	assert.deepEqual(acks, ['ACKED', 'ACKED', 'ACKED', 'ACKED'])
	assert.equal(distCalls, 1)
	assert.equal(deadLetters, 1)
})

test('fix1653: invalid-group-id acks away recorded once instead of decline-looping', async () => {
	const { acks, distCalls, deadLetters } = await runCycle('invalid-group-id', 'F1653-B')
	assert.deepEqual(acks, ['ACKED', 'ACKED', 'ACKED', 'ACKED'])
	assert.equal(distCalls, 1)
	assert.equal(deadLetters, 1)
})

test('fix1653 control: distribution-stale keeps the fix1362 recorded ack-away', async () => {
	const { acks, distCalls, deadLetters } = await runCycle('distribution-stale', 'F1653-C')
	assert.deepEqual(acks, ['ACKED', 'ACKED', 'ACKED', 'ACKED'])
	assert.equal(distCalls, 1)
	assert.equal(deadLetters, 1)
})

test('fix1653 control: a transient distribution failure still declines', async () => {
	const { acks, distCalls, deadLetters } = await runCycle('store-failed', 'F1653-D')
	assert.equal(acks[0], 'DECLINED')
	assert.ok(distCalls >= 2, 'the transient refusal is retried on redelivery')
	assert.equal(deadLetters, 0)
})

test('fix1653 control: an accepted distribution still commits and receipts', async () => {
	const h = makeSvc(baseSignal({ ...validBundle }))
	try {
		const ack = ackOf(await h.inject(msgStanza('F1653-E')))
		assert.equal(ack, 'ACKED')
		assert.equal(deliveryReceipts(h.sent).length, 1)
		assert.equal(h.events.decryptFailure.length, 0)
	} finally {
		h.svc.dispose()
	}
})
