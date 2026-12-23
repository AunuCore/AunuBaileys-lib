// fix1939 (HB-609 addendum 158): one message failing
// decryption and redelivering counted as a fresh
// consecutive failure every time — three redeliveries of
// one id reached the threshold and reset a healthy
// session. The run no longer advances for the same id.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'
const GROUP = '120363000000000000@g.us'

const makeSvc = (signalOver = {}, options = {}) => {
	const bus = new TypedBus()
	const events = { viewOnce: [], decryptFailure: [], escalation: [] }
	bus.on('messages.view-once-unavailable', (p) => events.viewOnce.push(p))
	bus.on('messages.decrypt-failure', (p) => events.decryptFailure.push(p))
	bus.on('messages.decrypt-failure-escalation', (p) => events.escalation.push(p))
	const handlers = new Map()
	const sent = []
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'halo' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'halo' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => undefined,
		identityKeyPair: async () => undefined,
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined,
		...signalOver
	}
	const port = {
		signal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: (node) => sent.push(node),
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000, lockTimeoutMs: 60, ...options })
	svc.start()
	const inject = (stanza) => {
		let result
		for (const h of [...(handlers.get(stanza.tag) ?? [])]) result = h(stanza)
		return result
	}
	const retryReceipts = () => sent.filter((n) => n.tag === 'receipt' && n.attrs.type === 'retry')
	return { svc, events, inject, sent, retryReceipts }
}

const notice = (from, id, participant) => ({
	tag: 'notification',
	attrs: { type: 'view_once_unavailable_fanout', from, id, ...(participant ? { participant } : {}) },
	content: []
})

const peerStanza = (id) => ({
	tag: 'message',
	attrs: { from: PEER, id, type: 'text' },
	content: [{ tag: 'enc', attrs: { type: 'msg' }, content: new Uint8Array([3]) }]
})

const pub = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}

const failingSvc = () => {
	let resets = 0
	const h = makeSvc({
		decryptFromPeer: async () => {
			throw new SignalError('decrypt-failed', 'decrypt-failed', {})
		},
		resetPeer: async () => {
			resets += 1
		},
		ownPreKeyBundle: async () => ({
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10) } }]
		}),
		identityKeyPair: async () => ({ publicKey: pub(12) })
	})
	return { ...h, resets: () => resets }
}

test('fix1939: three redeliveries of one id never escalate or reset', async () => {
	const h = failingSvc()
	try {
		for (let i = 0; i < 3; i += 1) await h.inject(peerStanza('M1'))
		assert.equal(h.events.decryptFailure.length, 3, 'the failure event still fires per redelivery')
		assert.equal(h.events.escalation.length, 0)
		assert.equal(h.resets(), 0)
	} finally {
		h.svc.dispose()
	}
})

test('fix1939 control: three distinct ids still escalate and reset', async () => {
	const h = failingSvc()
	try {
		for (const id of ['M1', 'M2', 'M3']) await h.inject(peerStanza(id))
		assert.equal(h.events.escalation.length, 1)
		assert.equal(h.resets(), 1)
	} finally {
		h.svc.dispose()
	}
})

test('fix1939: a same-id redelivery after distinct failures does not cross the threshold', async () => {
	const h = failingSvc()
	try {
		await h.inject(peerStanza('M1'))
		await h.inject(peerStanza('M2'))
		await h.inject(peerStanza('M2'))
		assert.equal(h.events.escalation.length, 0, 'the repeated id is not the third strike')
		await h.inject(peerStanza('M3'))
		assert.equal(h.events.escalation.length, 1, 'a third distinct id crosses')
	} finally {
		h.svc.dispose()
	}
})
