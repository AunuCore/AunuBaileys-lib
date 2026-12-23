// fix310-1708-corrupt-escalation-event-cadence.test.mjs —
// HB-609 addendum 148 (fix1708): the corrupt-code
// escalation threshold of 1 made the escalation event
// fire on every failure, flooding the host at traffic
// rate for a group whose sender-key state never heals.
// The event cadence now separates from recovery
// urgency: the event fires at the first failure, then
// at the standard threshold multiples, and corrupt
// recovery still runs immediately at the first failure.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'
const GROUP = '120363000000000000@g.us'

const makeSvc = (signal) => {
	const bus = new TypedBus()
	const events = { decryptFailure: [], escalation: [] }
	bus.on('messages.decrypt-failure', (p) => events.decryptFailure.push(p))
	bus.on('messages.decrypt-failure-escalation', (p) => events.escalation.push(p))
	const handlers = new Map()
	const port = {
		signal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: () => {},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000, lockTimeoutMs: 60 })
	svc.start()
	const inject = (stanza) => {
		let result
		for (const h of [...(handlers.get(stanza.tag) ?? [])]) result = h(stanza)
		return result
	}
	return { svc, events, inject }
}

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

const groupStanza = (id) => ({
	tag: 'message',
	attrs: { from: GROUP, participant: PEER, id, type: 'text' },
	content: [{ tag: 'enc', attrs: { type: 'skmsg' }, content: new Uint8Array([7]) }]
})
const peerStanza = (id) => ({
	tag: 'message',
	attrs: { from: PEER, id, type: 'text' },
	content: [{ tag: 'enc', attrs: { type: 'msg' }, content: new Uint8Array([3]) }]
})

test('control: an ordinary group load failure escalates at threshold multiples only', async () => {
	const signal = baseSignal({
		decryptFromGroup: async () => {
			throw new SignalError('no-sender-key', 'no-sender-key', {})
		}
	})
	const h = makeSvc(signal)
	try {
		for (let i = 1; i <= 7; i += 1) await h.inject(groupStanza(`C-${i}`))
		assert.equal(h.events.decryptFailure.length, 7)
		assert.equal(h.events.escalation.length, 2, 'escalations at failures 3 and 6')
	} finally {
		h.svc.dispose()
	}
})

test('a corrupt group sender-key state escalates at 1, 3, 6 — not on every failure', async () => {
	const signal = baseSignal({
		decryptFromGroup: async () => {
			throw new SignalError('corrupt-sender-key-state', 'corrupt-sender-key-state', {})
		}
	})
	const h = makeSvc(signal)
	try {
		for (let i = 1; i <= 7; i += 1) await h.inject(groupStanza(`T-${i}`))
		assert.equal(h.events.decryptFailure.length, 7)
		assert.equal(h.events.escalation.length, 3, 'escalations at failures 1, 3 and 6')
		assert.deepEqual(
			h.events.escalation.map((e) => e.failures),
			[1, 3, 6]
		)
	} finally {
		h.svc.dispose()
	}
})

test('a corrupt 1:1 record recovers at the first failure and escalates on the cadence', async () => {
	let resets = 0
	const signal = baseSignal({
		decryptFromPeer: async () => {
			throw new SignalError('corrupt-session', 'corrupt-session', {})
		},
		resetPeer: async () => {
			resets += 1
		}
	})
	const h = makeSvc(signal)
	try {
		await h.inject(peerStanza('P-1'))
		assert.equal(h.events.escalation.length, 1, 'the first failure escalates')
		assert.equal(resets, 1, 'corrupt recovery is immediate at the first failure')
		for (let i = 2; i <= 7; i += 1) await h.inject(peerStanza(`P-${i}`))
		assert.equal(h.events.decryptFailure.length, 7)
		assert.equal(h.events.escalation.length, 3, 'escalations at failures 1, 3 and 6')
	} finally {
		h.svc.dispose()
	}
})
