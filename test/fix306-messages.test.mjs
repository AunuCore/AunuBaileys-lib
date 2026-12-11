// Fix batch 3.0.6 — messages regressions.
//
// - HB-790 ADDENDUM 1: a port whose creds() THROWS when called
//   (the HB-790 constructor check only proves the method exists)
//   made every inbound stanza die silently: the bare creds()
//   derefs in MessagesService sat outside any try, and the throw
//   escaped into the receive catch-all, which swallows without an
//   event — no upsert, no receipt, redelivery hitting the same
//   deref forever. All five deref sites now read creds through a
//   guarded accessor that degrades a throw to the "no credentials
//   known" case the sites already handle (the same degradation
//   the bot-msmsg path always applied), so a well-formed stanza
//   is processed exactly as with creds() returning undefined.
//   HB-790 ADDENDUM 3 supersedes the addendum-1 GROUP case only:
//   a group send is now refused early with
//   messages/no-credentials while creds() cannot be read, because
//   the self-filter in ensureGroupDistribution cannot prove self
//   absent from the member list without a readable self JID. The
//   receive path and the post-frame outbound send still degrade
//   exactly as addendum 1 pins them.
// - HB-698 ADDENDUM 8: the retry-receipt chain did not know
//   dispose(): a receipt whose handler was already queued when
//   dispose() landed still ran and EMITTED on the shared bus
//   after disposal (receipt-failed / message-receipt.update /
//   media-update / distribution-failed). The chain dispatch and
//   the handler head now both refuse a disposed service, so a
//   queued receipt produces no post-dispose action at all —
//   while the no-dispose control still answers receipts fully.
// The scenarios are the run-1862 probe patterns as suite tests;
// every observable side effect carries a sequence number so
// "after dispose" is proven by sequence, not wall-clock.
// Fully offline: fake port / bus / signal provider.

import assert from 'node:assert/strict'
import test from 'node:test'

import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const PEER = '6281234567890@s.whatsapp.net'
const ME = '6285713921735@s.whatsapp.net'
const GROUP = '120363000000000000@g.us'
const PLAINTEXT = buildOutgoing({ text: 'halo' }).protoBytes
const FIXED_NOW = 1796276400000

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const instantSleep = async () => {}

// ---- sequence-tracked fakes ---------------------------------------------------

const makeHarness = (portOverrides = {}) => {
	let seq = 0
	const actions = []
	const mark = (kind, detail) => {
		seq += 1
		const entry = { seq, kind, detail }
		actions.push(entry)
		return entry
	}

	const signal = {
		calls: [],
		decryptFromPeer: async () => PLAINTEXT,
		decryptFromGroup: async () => PLAINTEXT,
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([9, 9, 9]) }),
		encryptForGroup: async () => new Uint8Array([8, 8, 8]),
		processPeerBundle: async (peerId) => {
			signal.calls.push(mark('processPeerBundle', peerId))
		},
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 1 }),
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({ preKeys: [], signedPreKey: undefined }),
		identityKeyPair: async () => ({ publicKey: new Uint8Array(33).fill(5) }),
		registrationId: async () => 1234,
		// HB-789 add. 3: full receive surface required at construction.
		processGroupDistribution: async () => {}
	}

	const bus = {
		events: [],
		on() {
			return () => {}
		},
		emit(event, payload) {
			const entry = mark('emit', event)
			bus.events.push({ seq: entry.seq, event, payload })
		}
	}

	const handlers = new Map()
	const sent = []
	const port = {
		identity: new IdentityMap(),
		signal,
		sendNode: (node) => {
			sent.push(mark('sendNode', `${node.tag}:${node.attrs?.id ?? ''}`))
			return undefined
		},
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) {
				handlers.set(tag, [])
			}

			handlers.get(tag).push(handler)
			return () => {}
		},
		query: async () => ({ tag: 'iq', attrs: {}, content: [] }),
		state: () => 'registered',
		creds: () => ({ me: { id: ME } }),
		...portOverrides
	}

	const deliver = (tag, node) => {
		for (const handler of handlers.get(tag) ?? []) {
			handler(node)
		}
	}

	return {
		port,
		bus,
		signal,
		sent,
		deliver,
		currentSeq: () => seq,
		afterSeq: (markSeq) => actions.filter((entry) => entry.seq > markSeq)
	}
}

const key32 = (fill) => new Uint8Array(32).fill(fill)
const bundleChildren = () => [
	{ tag: 'registration', attrs: {}, content: new Uint8Array([0, 0, 4, 210]) },
	{
		tag: 'keys',
		attrs: {},
		content: [
			{ tag: 'type', attrs: {}, content: new Uint8Array([5]) },
			{ tag: 'identity', attrs: {}, content: key32(0x11) },
			{
				tag: 'skey',
				attrs: {},
				content: [
					{ tag: 'id', attrs: {}, content: new Uint8Array([0, 0, 7]) },
					{ tag: 'value', attrs: {}, content: key32(0x22) },
					{ tag: 'signature', attrs: {}, content: new Uint8Array(64).fill(0x33) }
				]
			},
			{
				tag: 'prekey',
				attrs: {},
				content: [
					{ tag: 'id', attrs: {}, content: new Uint8Array([0, 0, 9]) },
					{ tag: 'value', attrs: {}, content: key32(0x44) }
				]
			}
		]
	}
]

const wellFormedStanza = (id) => ({
	tag: 'message',
	attrs: { from: PEER, id, type: 'text' },
	content: [{ tag: 'enc', attrs: { type: 'msg' }, content: new Uint8Array([1, 2, 3]) }]
})

// ---- HB-790 addendum 1: a throwing creds() must not silence the receive path --

test('HB-790 add.1: a throwing creds() does not silently swallow a well-formed stanza', async () => {
	const h = makeHarness({
		creds: () => {
			throw new Error('creds boom')
		}
	})
	const svc = new MessagesService(h.port, h.bus, { now: () => FIXED_NOW })
	svc.start()
	h.deliver('message', wellFormedStanza('MSG-T1'))
	await sleep(200)
	// Pre-fix this was events = [] and sendNode = 0: the stanza
	// vanished into the receive catch-all. The stanza must now be
	// processed exactly as the creds-undefined control below.
	assert.ok(
		h.bus.events.some((entry) => entry.event === 'messages.upsert'),
		'the stanza must be committed and announced, not silently lost'
	)
	assert.ok(
		h.sent.some((entry) => entry.detail.startsWith('receipt:')),
		'a delivery receipt must leave for the processed stanza'
	)
	svc.dispose()
})

test('HB-790 add.1: creds() returning undefined processes the stanza the same way (control)', async () => {
	const h = makeHarness({ creds: () => undefined })
	const svc = new MessagesService(h.port, h.bus, { now: () => FIXED_NOW })
	svc.start()
	h.deliver('message', wellFormedStanza('MSG-C1'))
	await sleep(200)
	assert.ok(h.bus.events.some((entry) => entry.event === 'messages.upsert'))
	assert.ok(h.sent.some((entry) => entry.detail.startsWith('receipt:')))
	svc.dispose()
})

test('HB-790 add.1: a throwing creds() does not fail an outbound send after the frame left', async () => {
	const h = makeHarness({
		creds: () => {
			throw new Error('creds boom')
		}
	})
	const svc = new MessagesService(h.port, h.bus, { sleep: instantSleep, now: () => FIXED_NOW })
	svc.start()
	const stored = await svc.send(PEER, { text: 'hi' }, { messageId: 'MSG-OUT-T1' })
	// The frame left before creds is read for the commit record;
	// a throw there must degrade to an unknown own id (''), never
	// fail a send that was already delivered.
	assert.equal(stored.from, '')
	assert.ok(h.sent.some((entry) => entry.detail === 'message:MSG-OUT-T1'))
	svc.dispose()
})

test('HB-790 add. 3: a throwing creds() now refuses a group send with messages/no-credentials (add. 1 proceed-on-throw superseded for group sends)', async () => {
	// HB-790 addendum 3 supersedes the addendum-1 group case above:
	// the portCreds degradation (throw -> undefined) is untouched —
	// the receive path and the post-frame outbound send still
	// degrade — but a group send cannot proceed without a readable
	// self JID. The self-filter in ensureGroupDistribution is the
	// only thing keeping our own JID out of the sender-key
	// distribution, and the service cannot prove self is absent from
	// the member list when creds() cannot be read. Proceeding would
	// attempt a 1:1 session with ourselves and fail the whole send
	// with a misleading messages/no-session dead letter. The send is
	// now refused early with messages/no-credentials (no frame
	// leaves, no dead letter), and the host retries once the
	// credentials recover. This [PEER]-only list has no self in it,
	// but the refusal is unconditional: without readable creds the
	// service cannot tell a self-free list from one that includes
	// self — SessionPort exposes no other self-identity source.
	const h = makeHarness({
		creds: () => {
			throw new Error('creds boom')
		}
	})
	const svc = new MessagesService(h.port, h.bus, { sleep: instantSleep, now: () => FIXED_NOW })
	svc.start()
	await assert.rejects(
		svc.send(GROUP, { text: 'g' }, { messageId: 'MSG-GRP-T1', groupMembers: [PEER] }),
		(err) => err.code === 'messages/no-credentials'
	)
	assert.equal(h.sent.length, 0, 'no frame left at all: the send was refused before any distribution or group frame')
	assert.ok(
		!h.bus.events.some((entry) => entry.event === 'messages.dead-letter'),
		'no dead letter: the refusal is not a delivery failure'
	)
	svc.dispose()
})

// ---- HB-698 addendum 8: a queued receipt handler must not run after dispose ---

test('HB-698 add.8: a 1:1 retry receipt queued before dispose produces no post-dispose action', async () => {
	const h = makeHarness()
	const svc = new MessagesService(h.port, h.bus, { sleep: instantSleep, now: () => FIXED_NOW })
	svc.start()
	await svc.send(PEER, { text: 'hi' }, { messageId: 'MSG-OUT-1' })
	h.deliver('receipt', {
		tag: 'receipt',
		attrs: { type: 'retry', from: PEER, id: 'MSG-OUT-1' },
		content: bundleChildren()
	})
	svc.dispose()
	const disposeSeq = h.currentSeq()
	await sleep(200)
	assert.deepEqual(
		h.afterSeq(disposeSeq),
		[],
		'no emit, sendNode or bundle injection may happen after dispose (pre-fix: processPeerBundle + messages.receipt-failed)'
	)
})

test('HB-698 add.8: a read receipt queued before dispose emits no message-receipt.update after dispose', async () => {
	const h = makeHarness()
	const svc = new MessagesService(h.port, h.bus, { sleep: instantSleep, now: () => FIXED_NOW })
	svc.start()
	h.deliver('receipt', { tag: 'receipt', attrs: { type: 'read', from: PEER, id: 'MSG-X' }, content: [] })
	svc.dispose()
	const disposeSeq = h.currentSeq()
	await sleep(200)
	assert.deepEqual(h.afterSeq(disposeSeq), [])
})

test('HB-698 add.8: a mediaretry receipt queued before dispose emits no messages.media-update after dispose', async () => {
	const h = makeHarness()
	const svc = new MessagesService(h.port, h.bus, { sleep: instantSleep, now: () => FIXED_NOW })
	svc.start()
	h.deliver('receipt', { tag: 'receipt', attrs: { type: 'mediaretry', from: PEER, id: 'MSG-X' }, content: [] })
	svc.dispose()
	const disposeSeq = h.currentSeq()
	await sleep(200)
	assert.deepEqual(h.afterSeq(disposeSeq), [])
})

test('HB-698 add.8: a group retry receipt queued before dispose produces no post-dispose action', async () => {
	const h = makeHarness()
	const svc = new MessagesService(h.port, h.bus, { sleep: instantSleep, now: () => FIXED_NOW })
	svc.start()
	await svc.send(GROUP, { text: 'g' }, { messageId: 'MSG-GRP-1', groupMembers: [PEER] })
	h.deliver('receipt', {
		tag: 'receipt',
		attrs: { type: 'retry', to: GROUP, participant: PEER, id: 'MSG-GRP-X' },
		content: bundleChildren()
	})
	svc.dispose()
	const disposeSeq = h.currentSeq()
	await sleep(200)
	assert.deepEqual(
		h.afterSeq(disposeSeq),
		[],
		'no emit, sendNode or bundle injection may happen after dispose (pre-fix: processPeerBundle + messages.distribution-failed)'
	)
})

test('HB-698 add.8: the same retry receipt without dispose is still answered in full (control)', async () => {
	const h = makeHarness()
	const svc = new MessagesService(h.port, h.bus, { sleep: instantSleep, now: () => FIXED_NOW })
	svc.start()
	await svc.send(PEER, { text: 'hi' }, { messageId: 'MSG-OUT-1' })
	const sentBefore = h.sent.length
	h.deliver('receipt', {
		tag: 'receipt',
		attrs: { type: 'retry', from: PEER, id: 'MSG-OUT-1' },
		content: bundleChildren()
	})
	await sleep(200)
	assert.ok(h.signal.calls.length >= 1, 'the carried bundle must be injected')
	assert.ok(
		h.sent.slice(sentBefore).some((entry) => entry.detail === 'message:MSG-OUT-1'),
		'the stored message must be re-sent under the same id'
	)
	assert.ok(
		!h.bus.events.some((entry) => entry.event === 'messages.receipt-failed'),
		'a healthy retry receipt produces no failure event'
	)
	svc.dispose()
})
