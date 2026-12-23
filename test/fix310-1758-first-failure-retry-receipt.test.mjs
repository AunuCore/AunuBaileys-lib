// fix310-1758-first-failure-retry-receipt.test.mjs —
// fix1758 (batch 3.1.0 item 72, owner order 2026-12-22):
// a 1:1 decrypt failure with a diverged-chain verdict
// (signal/mac-failed, signal/decrypt-failed) below the
// escalation threshold sent nothing — the stanza was
// acked away, the in-memory run counter reset on every
// restart, and the message was lost silently with no
// re-send ever provoked (production: DM lost while
// plaintext channel messages arrived). The first such
// failure now draws the bundled retry receipt (the
// load-phase machinery, per-message stamp cap shared),
// without a session reset below the threshold; the
// threshold recovery (bundle, reset, receipt) is
// unchanged. Malformed/validation verdicts and group
// channels still draw no receipt below the threshold.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'
const GROUP = '120363000000000000@g.us'
const err = (suffix) => new SignalError(suffix, suffix)

const makeSvc = (signal) => {
	const bus = new TypedBus()
	const events = { upserts: [], decryptFailure: [], escalation: [] }
	bus.on('messages.upsert', (p) => events.upserts.push(p))
	bus.on('messages.decrypt-failure', (p) => events.decryptFailure.push(p))
	bus.on('messages.decrypt-failure-escalation', (p) => events.escalation.push(p))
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
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000, lockTimeoutMs: 60 })
	svc.start()
	const inject = async (stanza) => {
		for (const h of [...(handlers.get(stanza.tag) ?? [])]) await h(stanza)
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
	ownPreKeyBundle: async () => ({
		signedPreKey: { keyId: 11, keyPair: { publicKey: new Uint8Array(32).fill(3) }, signature: new Uint8Array(64).fill(5) },
		preKeys: [{ keyId: 12, keyPair: { publicKey: new Uint8Array(32).fill(4) } }]
	}),
	identityKeyPair: async () => ({ publicKey: new Uint8Array(32).fill(2) }),
	registrationId: async () => 42,
	peerSessionInfo: async () => undefined,
	...over
})

const peerStanza = (id) => ({
	tag: 'message',
	attrs: { from: PEER, id, type: 'text' },
	content: [{ tag: 'enc', attrs: { type: 'msg' }, content: new Uint8Array([3]) }]
})
const groupStanza = (id) => ({
	tag: 'message',
	attrs: { from: GROUP, participant: PEER, id, type: 'text' },
	content: [{ tag: 'enc', attrs: { type: 'skmsg' }, content: new Uint8Array([7]) }]
})
const retryReceipts = (sent) => sent.filter((n) => n.tag === 'receipt' && n.attrs?.type === 'retry')

test('fix1758: the first diverged-chain DM failure draws a bundled retry receipt, no reset', async () => {
	let resets = 0
	const signal = baseSignal({
		decryptFromPeer: async () => { throw err('mac-failed') },
		resetPeer: async () => { resets += 1 }
	})
	const h = makeSvc(signal)
	try {
		await h.inject(peerStanza('F1758M1'))
		const receipts = retryReceipts(h.sent)
		assert.equal(receipts.length, 1, 'one retry receipt on the first failure')
		assert.equal(receipts[0].attrs.id, 'F1758M1')
		assert.equal(receipts[0].attrs.to, PEER)
		const tags = receipts[0].content.map((c) => c.tag)
		assert.ok(tags.includes('retry') && tags.includes('registration') && tags.includes('keys'), 'receipt carries the session bundle')
		assert.equal(resets, 0, 'no session reset below the threshold')
		assert.equal(h.events.escalation.length, 0)
	} finally {
		h.svc.dispose()
	}
})

test('fix1758: a plain decrypt-failed verdict draws the same first-failure receipt', async () => {
	let resets = 0
	const signal = baseSignal({
		decryptFromPeer: async () => { throw err('decrypt-failed') },
		resetPeer: async () => { resets += 1 }
	})
	const h = makeSvc(signal)
	try {
		await h.inject(peerStanza('F1758D1'))
		assert.equal(retryReceipts(h.sent).length, 1)
		assert.equal(resets, 0)
	} finally {
		h.svc.dispose()
	}
})

test('fix1758: each distinct lost DM draws its own receipt; the peer re-send then commits', async () => {
	let diverged = true
	const signal = baseSignal({
		decryptFromPeer: async () => {
			if (diverged) throw err('mac-failed')
			return buildMessageProto({ text: 'menu' })
		}
	})
	const h = makeSvc(signal)
	try {
		await h.inject(peerStanza('F1758A'))
		await h.inject(peerStanza('F1758B'))
		assert.deepEqual(retryReceipts(h.sent).map((n) => n.attrs.id), ['F1758A', 'F1758B'])
		// The peer rebuilt the session from the bundle and re-sent.
		diverged = false
		await h.inject(peerStanza('F1758A'))
		assert.equal(h.events.upserts.length, 1, 're-sent DM commits and upserts')
	} finally {
		h.svc.dispose()
	}
})

test('fix1758 control: a malformed validation verdict draws no receipt', async () => {
	const signal = baseSignal({
		decryptFromPeer: async () => { throw err('unsupported-kind') }
	})
	const h = makeSvc(signal)
	try {
		await h.inject(peerStanza('F1758V1'))
		assert.equal(retryReceipts(h.sent).length, 0)
		assert.equal(h.events.decryptFailure.length, 1)
	} finally {
		h.svc.dispose()
	}
})

test('fix1758 control: a group MAC failure below the threshold draws no receipt', async () => {
	const signal = baseSignal({
		decryptFromGroup: async () => { throw err('mac-failed') }
	})
	const h = makeSvc(signal)
	try {
		await h.inject(groupStanza('F1758G1'))
		assert.equal(retryReceipts(h.sent).length, 0)
	} finally {
		h.svc.dispose()
	}
})

test('fix1758: repeated failures of one message spend the shared per-message stamp cap', async () => {
	const signal = baseSignal({
		decryptFromPeer: async () => { throw err('mac-failed') }
	})
	const h = makeSvc(signal)
	try {
		for (let i = 0; i < 8; i += 1) await h.inject(peerStanza('F1758CAP'))
		const receipts = retryReceipts(h.sent)
		assert.equal(receipts.length, 5, 'cap of five receipts per message id')
		assert.deepEqual(
			receipts.map((n) => n.content.find((c) => c.tag === 'retry')?.attrs?.count),
			['1', '2', '3', '4', '5']
		)
	} finally {
		h.svc.dispose()
	}
})
