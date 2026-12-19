// fix1447 (HB-609 addendum 139): the group signature
// decline gate read the channel failure run, not a
// per-message budget — in a burst of distinct group
// messages ahead of the healing re-distribution, the
// third distinct message acked away on its first
// delivery, and its dead letter reported the run
// count as its attempts. The gate now spends the
// per-message decline budget like the load-phase
// class; the run still drives escalation only.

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

const pub = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}
const goodBundle = () => ({
	signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7) }, signature: new Uint8Array(64).fill(9) },
	preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10) } }]
})

const signatureFailure = () => {
	const failure = new SignalError('invalid-ciphertext', 'invalid-ciphertext', {})
	failure.context = { signatureFailure: true }
	return failure
}

const makeSvc = () => {
	const bus = new TypedBus()
	const events = { escalations: [] }
	bus.on('messages.decrypt-failure-escalation', (p) => events.escalations.push(p))
	const handlers = new Map()
	const sent = []
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'halo' }),
		decryptFromGroup: async () => {
			throw signatureFailure()
		},
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => goodBundle(),
		identityKeyPair: async () => ({ publicKey: pub(12) }),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined
	}
	const port = {
		signal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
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
	return { svc, events, sent, inject }
}

const groupStanza = (id) => ({
	tag: 'message',
	attrs: { from: GROUP, participant: PEER, id, type: 'text' },
	content: [{ tag: 'enc', attrs: { type: 'skmsg' }, content: new Uint8Array([9]) }]
})
const ackOf = (result) => (result === ACK_DECLINED ? 'DECLINED' : 'ACKED')
const retryReceipts = (sent) => sent.filter((n) => n.tag === 'receipt' && n.attrs?.type === 'retry')

test('fix1447: distinct messages each decline on first delivery — the run never acks a fresh message away', async () => {
	const h = makeSvc()
	try {
		const acks = []
		for (let i = 1; i <= 5; i += 1) {
			acks.push(ackOf(await h.inject(groupStanza(`F1447-D${i}`))))
		}
		assert.deepEqual(acks, ['DECLINED', 'DECLINED', 'DECLINED', 'DECLINED', 'DECLINED'], 'every distinct message keeps its redelivery')
		assert.equal(h.svc.deadLetters().length, 0, 'no distinct message dead-letters on first delivery')
		assert.equal(retryReceipts(h.sent).length, 0, 'no recovery receipt before any message exhausts its own budget')
		assert.equal(h.events.escalations.length, 1, 'the channel run still escalates at the threshold')
	} finally {
		h.svc.dispose()
	}
})

test('fix1447: one message exhausts its own budget, then acks away with receipt and one dead letter', async () => {
	const h = makeSvc()
	try {
		const acks = []
		for (let i = 0; i < 4; i += 1) {
			acks.push(ackOf(await h.inject(groupStanza('F1447-S1'))))
		}
		assert.deepEqual(acks, ['DECLINED', 'DECLINED', 'ACKED', 'ACKED'])
		const dead = h.svc.deadLetters().filter((e) => e.errorCode === 'messages/group-signature-exhausted')
		assert.equal(dead.length, 1, 'exactly one dead letter across the ack-away and its redelivery')
		assert.equal(dead[0].attempts, 3, 'attempts is the per-message decline count, not the channel run')
		assert.ok(retryReceipts(h.sent).length >= 1, 'the recovery receipt asks for the healing re-distribution')
		assert.ok(retryReceipts(h.sent).every((n) => n.attrs?.participant === PEER), 'the receipt names the group participant')
	} finally {
		h.svc.dispose()
	}
})
