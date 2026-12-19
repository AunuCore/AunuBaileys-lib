// fix1448 (HB-609 addendum 140): signal/corrupt-identity
// acked away on the first failure — a verdict on our
// own identity store, the same class as
// identity-failed, but with no decline budget, no
// dead letter, and no redelivery once the host
// repaired the store. It now takes the transient
// infrastructure path (decline budget, dead letter,
// recovery receipt), still without a strike or an
// escalation.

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

const makeSvc = (signalOver) => {
	const bus = new TypedBus()
	const events = { decryptFailure: [], escalations: [] }
	bus.on('messages.decrypt-failure', (p) => events.decryptFailure.push(p))
	bus.on('messages.decrypt-failure-escalation', (p) => events.escalations.push(p))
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
		peerSessionInfo: async () => undefined,
		...validBundle,
		...signalOver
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
	return { svc, events, sent, resetPeerIds, inject }
}

const msgStanza = (id) => ({ tag: 'message', attrs: { from: PEER, id, type: 'text' }, content: [{ tag: 'enc', attrs: { type: 'msg' }, content: new Uint8Array([9]) }] })
const groupStanza = (id) => ({ tag: 'message', attrs: { from: GROUP, participant: PEER, id, type: 'text' }, content: [{ tag: 'enc', attrs: { type: 'skmsg' }, content: new Uint8Array([9]) }] })
const ackOf = (result) => (result === ACK_DECLINED ? 'DECLINED' : 'ACKED')
const retryReceipts = (sent) => sent.filter((n) => n.tag === 'receipt' && n.attrs?.type === 'retry')
const corruptIdentity = () => new SignalError('corrupt-identity', 'the stored identity material is malformed')

test('fix1448: a 1:1 corrupt-identity verdict declines within budget, then acks away with a record', async () => {
	const h = makeSvc({
		decryptFromPeer: async () => {
			throw corruptIdentity()
		}
	})
	try {
		const acks = []
		for (let i = 0; i < 3; i += 1) acks.push(ackOf(await h.inject(msgStanza('F1448-1'))))
		assert.deepEqual(acks, ['DECLINED', 'DECLINED', 'ACKED'], 'two declines, then the ack-away')
		assert.equal(h.svc.deadLetters().length, 1, 'exactly one dead-letter record')
		assert.equal(h.svc.deadLetters()[0].errorCode, 'messages/transient-infra-exhausted')
		assert.ok(retryReceipts(h.sent).length >= 1, 'the recovery receipt was drawn at exhaustion')
		assert.equal(h.events.decryptFailure.length, 3, 'every failure was recorded')
		assert.equal(h.events.escalations.length, 0, 'no strike, no escalation for a store verdict')
		assert.deepEqual(h.resetPeerIds, [], 'the healthy peer session is never reset')
	} finally {
		h.svc.dispose()
	}
})

test('fix1448: a group corrupt-identity verdict takes the same path', async () => {
	const h = makeSvc({
		decryptFromGroup: async () => {
			throw corruptIdentity()
		}
	})
	try {
		const acks = []
		for (let i = 0; i < 3; i += 1) acks.push(ackOf(await h.inject(groupStanza('F1448-G1'))))
		assert.deepEqual(acks, ['DECLINED', 'DECLINED', 'ACKED'])
		assert.equal(h.svc.deadLetters().length, 1)
		assert.ok(retryReceipts(h.sent).length >= 1)
	} finally {
		h.svc.dispose()
	}
})

test('fix1448 control: identity-failed keeps its decline path beside it', async () => {
	const h = makeSvc({
		decryptFromPeer: async () => {
			throw new SignalError('identity-failed', 'failed to load the identity')
		}
	})
	try {
		const acks = []
		for (let i = 0; i < 3; i += 1) acks.push(ackOf(await h.inject(msgStanza('F1448-C1'))))
		assert.deepEqual(acks, ['DECLINED', 'DECLINED', 'ACKED'])
		assert.equal(h.svc.deadLetters().length, 1)
	} finally {
		h.svc.dispose()
	}
})
