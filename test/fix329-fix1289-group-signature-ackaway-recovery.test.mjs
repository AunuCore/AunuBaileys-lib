// fix1289 (HB-609 addendum 129): the group-signature
// class acked away at the escalation threshold with no
// recovery receipt and no dead letter — the server
// stopped redelivering, the sender never learned its
// signature kept failing, and the loss left no record.
// The ack-away now mirrors the load-phase class: a
// participant-named recovery receipt under the stamp
// cap, plus one dead letter per message.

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
const err = (suffix) => new SignalError(suffix, suffix, {})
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

const makeSvc = (signal) => {
	const bus = new TypedBus()
	const events = { upserts: [], decryptFailure: [] }
	bus.on('messages.upsert', (p) => events.upserts.push(p))
	bus.on('messages.decrypt-failure', (p) => events.decryptFailure.push(p))
	const handlers = new Map()
	const sent = []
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

const baseSignal = (over) => ({
	encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
	encryptForGroup: async () => new Uint8Array([1]),
	createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
	processPeerBundle: async () => {},
	decryptFromPeer: async () => buildMessageProto({ text: 'halo' }),
	decryptFromGroup: async () => buildMessageProto({ text: 'halo' }),
	processGroupDistribution: async () => {},
	resetPeer: async () => {},
	ownPreKeyBundle: async () => goodBundle(),
	identityKeyPair: async () => ({ publicKey: pub(12) }),
	registrationId: async () => 4242,
	peerSessionInfo: async () => undefined,
	...over
})

const groupStanza = (id, content, participant = PEER) => ({ tag: 'message', attrs: { from: GROUP, participant, id, type: 'text' }, content })
const enc = (type, body, extra = {}) => ({ tag: 'enc', attrs: { type, ...extra }, content: body })

const signatureFailure = () => {
	const failure = err('invalid-ciphertext')
	failure.context = { signatureFailure: true }
	return failure
}

test('fix1289: signature ack-away sends a recovery receipt and records a dead letter', async () => {
	const signal = baseSignal({
		decryptFromGroup: async () => {
			throw signatureFailure()
		}
	})
	const h = makeSvc(signal)
	try {
		// HB-609 addendum 139 (fix1447): the ack-away now
		// spends the per-message decline budget, so the
		// series redelivers ONE message — distinct ids
		// each keep their own budget (covered by the
		// fix1447 regression test).
		const acks = []
		for (let i = 1; i <= 5; i += 1) {
			acks.push(await h.inject(groupStanza('F1289-1', [enc('skmsg', new Uint8Array([9]))])))
		}
		assert.deepEqual(
			acks.map((a) => (a === ACK_DECLINED ? 'DECLINED' : 'ACKED')),
			['DECLINED', 'DECLINED', 'ACKED', 'ACKED', 'ACKED']
		)
		const receipts = h.sent.filter((n) => n.tag === 'receipt' && n.attrs?.type === 'retry')
		assert.ok(receipts.length >= 1, `expected a recovery receipt at the ack-away, saw ${receipts.length}`)
		assert.ok(
			receipts.every((n) => n.attrs?.participant === PEER),
			'the recovery receipt names the group participant'
		)
		const dead = h.svc.deadLetters().filter((e) => e.errorCode === 'messages/group-signature-exhausted')
		assert.ok(dead.length >= 1, `expected a group-signature-exhausted dead letter, saw ${JSON.stringify(h.svc.deadLetters().map((e) => e.errorCode))}`)
	} finally {
		h.svc.dispose()
	}
})

test('fix1289: below the threshold the decline stands alone — no receipt, no dead letter (control)', async () => {
	const signal = baseSignal({
		decryptFromGroup: async () => {
			throw signatureFailure()
		}
	})
	const h = makeSvc(signal)
	try {
		const first = await h.inject(groupStanza('F1289C-1', [enc('skmsg', new Uint8Array([9]))]))
		assert.equal(first, ACK_DECLINED)
		assert.equal(h.sent.filter((n) => n.tag === 'receipt').length, 0)
		assert.equal(h.svc.deadLetters().length, 0)
	} finally {
		h.svc.dispose()
	}
})

test('fix1289: a repeated ack-away for one message records one dead letter', async () => {
	const signal = baseSignal({
		decryptFromGroup: async () => {
			throw signatureFailure()
		}
	})
	const h = makeSvc(signal)
	try {
		// HB-609 addendum 139 (fix1447): drive ONE
		// message to its budget exhaustion, then
		// redeliver it past the ack-away.
		for (let i = 1; i <= 3; i += 1) {
			await h.inject(groupStanza('F1289R-1', [enc('skmsg', new Uint8Array([9]))]))
		}
		await h.inject(groupStanza('F1289R-1', [enc('skmsg', new Uint8Array([9]))]))
		const dead = h.svc.deadLetters().filter((e) => e.errorCode === 'messages/group-signature-exhausted')
		assert.equal(dead.length, 1, `expected exactly one dead letter across the repeated ack-away, saw ${dead.length}`)
	} finally {
		h.svc.dispose()
	}
})
