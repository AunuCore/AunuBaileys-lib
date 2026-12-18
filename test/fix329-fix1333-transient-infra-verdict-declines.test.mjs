// fix329-fix1333 — HB-1035 addendum 57: transient
// infrastructure verdicts (signal/store-failed,
// signal/identity-failed) were acked away on first
// sight — no decline, no recovery receipt, no
// record — while every sibling transient verdict
// declines within a per-message budget and only
// then acks away with a dead-letter and a receipt.
// The stored state is unchanged by these failures,
// so a redelivery can heal; the verdicts now take
// the same decline-budget path.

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
	peerSessionInfo: async () => undefined,
	...validBundle,
	...over
})

const makeSvc = (signal) => {
	const bus = new TypedBus()
	const events = { decryptFailure: [], deadLetter: [] }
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

const msgStanza = (id, content, from = PEER) => ({ tag: 'message', attrs: { from, id, type: 'text' }, content })
const groupStanza = (id, content, participant = PEER) => ({ tag: 'message', attrs: { from: GROUP, participant, id, type: 'text' }, content })
const enc = (type, body) => ({ tag: 'enc', attrs: { type }, content: body })
const ackOf = (result) => (result === ACK_DECLINED ? 'DECLINED' : 'ACKED')
const retryReceipts = (sent) => sent.filter((n) => n.tag === 'receipt' && n.attrs?.type === 'retry')
const err = (suffix, message) => new SignalError(suffix, message ?? suffix)

test('HB-1035 add. 57: a 1:1 store-failed verdict declines within budget, then acks away with a record', async () => {
	const h = makeSvc(baseSignal({ decryptFromPeer: async () => { throw err('store-failed', 'failed to store the session record') } }))
	try {
		const acks = []
		for (let i = 0; i < 3; i++) acks.push(ackOf(await h.inject(msgStanza('K1SF', [enc('msg', new Uint8Array([9]))]))))
		assert.deepEqual(acks, ['DECLINED', 'DECLINED', 'ACKED'], 'two declines, then the ack-away')
		assert.equal(h.svc.deadLetters().length, 1, 'exactly one dead-letter record')
		assert.equal(h.svc.deadLetters()[0].errorCode, 'messages/transient-infra-exhausted')
		assert.ok(retryReceipts(h.sent).length >= 1, 'the recovery receipt was drawn at exhaustion')
		assert.equal(h.events.decryptFailure.length, 3, 'every failure was recorded')
	} finally {
		h.svc.dispose()
	}
})

test('HB-1035 add. 57: a 1:1 identity-failed verdict takes the same path', async () => {
	const h = makeSvc(baseSignal({ decryptFromPeer: async () => { throw err('identity-failed', 'failed to load the identity') } }))
	try {
		const acks = []
		for (let i = 0; i < 3; i++) acks.push(ackOf(await h.inject(msgStanza('K1IF', [enc('msg', new Uint8Array([9]))]))))
		assert.deepEqual(acks, ['DECLINED', 'DECLINED', 'ACKED'])
		assert.equal(h.svc.deadLetters().length, 1)
		assert.ok(retryReceipts(h.sent).length >= 1)
	} finally {
		h.svc.dispose()
	}
})

test('HB-1035 add. 57: a group store-failed verdict takes the same path', async () => {
	const h = makeSvc(baseSignal({ decryptFromGroup: async () => { throw err('store-failed', 'failed to load the sender-key state') } }))
	try {
		const acks = []
		for (let i = 0; i < 3; i++) acks.push(ackOf(await h.inject(groupStanza('K1GSF', [enc('skmsg', new Uint8Array([9]))]))))
		assert.deepEqual(acks, ['DECLINED', 'DECLINED', 'ACKED'])
		assert.equal(h.svc.deadLetters().length, 1)
		assert.ok(retryReceipts(h.sent).length >= 1)
	} finally {
		h.svc.dispose()
	}
})

test('HB-1035 add. 57: sibling verdicts keep their existing paths', async () => {
	const lockTimeout = makeSvc(baseSignal({ decryptFromPeer: async () => { throw err('lock-timeout', 'the signal operation did not settle') } }))
	try {
		assert.equal(ackOf(await lockTimeout.inject(msgStanza('K1LT', [enc('msg', new Uint8Array([9]))]))), 'DECLINED', 'lock-timeout still declines')
	} finally {
		lockTimeout.svc.dispose()
	}
	const noSession = makeSvc(baseSignal({ decryptFromPeer: async () => { throw err('no-session', 'no session record') } }))
	try {
		await noSession.inject(msgStanza('K1NS', [enc('msg', new Uint8Array([9]))]))
		assert.ok(retryReceipts(noSession.sent).length >= 1, 'no-session still draws its recovery receipt')
	} finally {
		noSession.svc.dispose()
	}
})
