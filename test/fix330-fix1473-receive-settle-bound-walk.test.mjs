// fix1473 (HB-1035 addendum 51): the receive settle bound
// declared to the core ack was a fixed 12x the lock bound,
// below the enc-candidate walk's own worst case alone —
// 16 candidates, each a bounded decrypt (group candidates
// also spend their alternate-form attempts). A walk of
// slow transient-infrastructure failures therefore settled
// after the ack bound had already fired: the decline could
// no longer withhold the ack, and a tail candidate that
// would have decrypted was never assessed inside the ack
// window. The declared bound is now derived from the walk
// budget (candidates x bounded waits per candidate) plus
// the pipeline stage allowance, so a walk still inside its
// attempt budget settles before the ack fires.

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
const LOCK_MS = 500
// The walk budget the bound must cover: 16 enc candidates,
// each spending up to 5 bounded decrypt attempts (canonical
// plus the fallback slots), plus the 12x stage allowance
// for the bounded pipeline stages outside the walk.
const WALK_BUDGET_MS = (16 * 5 + 12) * LOCK_MS

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const err = (suffix) => new SignalError(suffix, suffix, {})

const makeSvc = (signalOver) => {
	const bus = new TypedBus()
	const events = { upserts: [], decryptFailure: [] }
	bus.on('messages.upsert', (p) => events.upserts.push(p.message))
	bus.on('messages.decrypt-failure', (p) => events.decryptFailure.push(p))
	const handlers = new Map()
	const registrations = []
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
		ownPreKeyBundle: async () => ({
			signedPreKey: { keyId: 1, keyPair: { publicKey: new Uint8Array(33).fill(7) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: new Uint8Array(33).fill(10) } }]
		}),
		identityKeyPair: async () => ({ publicKey: new Uint8Array(33).fill(12) }),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined,
		...signalOver
	}
	const port = {
		signal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: (n) => {
			sent.push(n)
		},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: (tag, handler, options) => {
			registrations.push({ tag, options })
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000, lockTimeoutMs: LOCK_MS })
	svc.start()
	const inject = async (stanza) => {
		let result
		for (const h of [...(handlers.get(stanza.tag) ?? [])]) result = await h(stanza)
		return result
	}
	const declaredBoundMs = registrations.find((entry) => entry.tag === 'message')?.options?.settleBoundMs
	return { svc, events, sent, inject, declaredBoundMs }
}

// The core ack settlement, reduced to its bound race: the
// handler promise races the declared settle bound; a bound
// that fires first acks the stanza whatever the handler
// later decides (HB-1035 addenda 2/8/37).
const settleAgainstBound = async (h, stanza) => {
	let boundTimer
	const boundFired = new Promise((resolve) => {
		boundTimer = setTimeout(() => resolve('bound'), h.declaredBoundMs)
	})
	try {
		const winner = await Promise.race([h.inject(stanza).then((result) => ({ kind: 'settled', result })), boundFired.then(() => ({ kind: 'bound' }))])
		return winner
	} finally {
		clearTimeout(boundTimer)
	}
}

// Fixture amended for fix1839 (HB-609 addendum 155):
// identical enc copies (same type + bytes + hidden mark)
// now dedupe before the attempt cap, so the original
// 16 identical bodies collapsed to a single attempted
// candidate and the slow-walk bound was no longer
// exercised. Each candidate below carries a distinct
// body, keeping all 16 attempted (and, for the group
// walk, their alternate-form attempts) so the settle
// bound is still proven against the full walk budget.
const peerStanza16 = (id) => ({
	tag: 'message',
	attrs: { from: PEER, id, type: 'text' },
	content: Array.from({ length: 16 }, (_, i) => ({ tag: 'enc', attrs: { type: 'msg' }, content: new Uint8Array([9, i]) }))
})

const groupStanza16 = (id) => ({
	tag: 'message',
	attrs: { from: GROUP, participant: PEER, id, type: 'text' },
	content: Array.from({ length: 16 }, (_, i) => ({ tag: 'enc', attrs: { type: 'skmsg' }, content: new Uint8Array([9, i]) }))
})

test('fix1473: the declared receive settle bound covers the enc walk budget', async () => {
	const h = makeSvc({})
	try {
		assert.equal(typeof h.declaredBoundMs, 'number', 'the message handler declares a settle bound')
		assert.ok(Number.isFinite(h.declaredBoundMs), 'the declared bound stays finite')
		assert.ok(
			h.declaredBoundMs >= WALK_BUDGET_MS,
			`the declared bound ${h.declaredBoundMs}ms must cover the walk budget ${WALK_BUDGET_MS}ms (16 candidates x bounded attempts + stages), not a fixed multiple below it`
		)
	} finally {
		h.svc.dispose()
	}
})

test('fix1473: a slow 16-candidate 1:1 walk reaches its decryptable tail inside the ack bound', async () => {
	let calls = 0
	const h = makeSvc({
		decryptFromPeer: async () => {
			calls += 1
			await sleepMs(400)
			if (calls < 16) {
				throw err('identity-failed')
			}

			return buildMessageProto({ text: 'halo' })
		}
	})
	try {
		const winner = await settleAgainstBound(h, peerStanza16('FIX1473-PEER'))
		assert.equal(winner.kind, 'settled', `the walk must settle before the ack bound fires (bound ${h.declaredBoundMs}ms)`)
		assert.notEqual(winner.result, ACK_DECLINED, 'the decryptable tail candidate commits instead of declining past the ack')
		assert.equal(calls, 16, 'every candidate was assessed')
		assert.equal(h.events.upserts.filter((m) => m.id === 'FIX1473-PEER').length, 1, 'the tail candidate committed')
	} finally {
		h.svc.dispose()
	}
})

test('fix1473: a slow 16-candidate group walk reaches its decryptable tail inside the ack bound', async () => {
	let calls = 0
	const h = makeSvc({
		decryptFromGroup: async () => {
			calls += 1
			await sleepMs(220)
			if (calls < 31) {
				throw err('no-sender-key')
			}

			return buildMessageProto({ text: 'halo' })
		}
	})
	try {
		const winner = await settleAgainstBound(h, groupStanza16('FIX1473-GROUP'))
		assert.equal(winner.kind, 'settled', `the group walk must settle before the ack bound fires (bound ${h.declaredBoundMs}ms)`)
		assert.notEqual(winner.result, ACK_DECLINED, 'the decryptable tail candidate commits instead of declining past the ack')
		assert.equal(calls, 31, 'every candidate and its alternate-form attempt was assessed')
		assert.equal(h.events.upserts.filter((m) => m.id === 'FIX1473-GROUP').length, 1, 'the tail candidate committed')
	} finally {
		h.svc.dispose()
	}
})

test('fix1473 control: a single fast candidate still settles and commits inside the bound', async () => {
	const h = makeSvc({
		decryptFromPeer: async () => {
			await sleepMs(50)
			return buildMessageProto({ text: 'halo' })
		}
	})
	try {
		const winner = await settleAgainstBound(h, {
			tag: 'message',
			attrs: { from: PEER, id: 'FIX1473-ONE', type: 'text' },
			content: [{ tag: 'enc', attrs: { type: 'msg' }, content: new Uint8Array([9]) }]
		})
		assert.equal(winner.kind, 'settled')
		assert.notEqual(winner.result, ACK_DECLINED)
		assert.equal(h.events.upserts.filter((m) => m.id === 'FIX1473-ONE').length, 1)
	} finally {
		h.svc.dispose()
	}
})
