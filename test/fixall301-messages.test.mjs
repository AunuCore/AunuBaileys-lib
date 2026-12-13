// Fix-All 3.0.1 regression tests for the messages service and the
// transport backoff helper (HB-547, HB-548, HB-549 + faset 2, HB-555,
// HB-556, HB-557, HB-561, HB-562, O-1470-A). Same rig style as
// followup3-retry.test.mjs: a scriptable fake port and a stub signal
// provider. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError, TransportError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { buildSenderKeyDistributionProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { ReconnectTimer, backoffDelay } from '../dist/esm/kernel/transport/transport.js'

const ME_JID = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const B_ID = '628222'
const B_LID = '9988776655@lid'
const GROUP = '120363091111111111@g.us'
const MAX_TIMER_MS = 2_147_483_647
const instantSleep = async () => {}

const waitFor = async (predicate, label) => {
	for (let i = 0; i < 200; i++) {
		if (predicate()) {
			return
		}

		await new Promise((resolve) => setTimeout(resolve, 5))
	}

	throw new Error(`timed out waiting for ${label}`)
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

class FakePort {
	constructor(signal, meJid) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.sent = []
		this.attempted = []
		this.handlers = new Map()
		this.meJid = meJid
		this.failNextMessageSends = 0
		this.failReceipts = false
	}

	sendNode(node) {
		if (node.tag === 'message') {
			this.attempted.push(node)
			if (this.failNextMessageSends > 0) {
				this.failNextMessageSends -= 1
				throw new TransportError('transport/send-failed', 'scripted send failure')
			}
		}

		if (node.tag === 'receipt' && this.failReceipts) {
			throw new TransportError('transport/send-failed', 'scripted receipt failure')
		}

		this.sent.push(node)
	}

	async query() {
		throw new Error('query is not used by these tests')
	}

	onNode(tag, handler) {
		let set = this.handlers.get(tag)
		if (!set) {
			set = new Set()
			this.handlers.set(tag, set)
		}

		set.add(handler)
		return () => set.delete(handler)
	}

	state() {
		return 'registered'
	}

	creds() {
		return this.meJid ? { me: { id: this.meJid } } : undefined
	}

	inject(node) {
		for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
			handler(node)
		}
	}

	messages() {
		return this.sent.filter((node) => node.tag === 'message')
	}

	to(jid) {
		return this.messages().filter((node) => node.attrs.to === jid)
	}

	receipts() {
		return this.sent.filter((node) => node.tag === 'receipt')
	}
}

class StubSignal {
	constructor() {
		this.keyId = 100
		this.plaintext = buildOutgoing({ text: 'halo masuk' }).protoBytes
		this.failDecrypt = false
		this.decryptPeerIds = []
		this.decryptGroupSenderIds = []
		this.distributionSenderIds = []
		this.resetPeerIds = []
		this.encryptGate = undefined
		this.activeEncrypts = 0
		this.maxActiveEncrypts = 0
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([this.keyId & 0xff, 0xaa, 0x55]), keyId: this.keyId }
	}

	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}

	async encryptForPeer(_peerId, protoBytes) {
		this.activeEncrypts += 1
		this.maxActiveEncrypts = Math.max(this.maxActiveEncrypts, this.activeEncrypts)
		try {
			if (this.encryptGate !== undefined) {
				await this.encryptGate
			}

			return { kind: 'msg', body: protoBytes }
		} finally {
			this.activeEncrypts -= 1
		}
	}

	async processPeerBundle() {}

	// The recovery-bundle surface (HB-609): the service builds the
	// recovery bundle from these before it resets. This stub predates
	// that surface and silently relied on the old reset-first order
	// plus the never-throws bare fallback; with the HB-609 addendum 1
	// order (bundle first, abort on failure) the double must implement
	// the contract or every recovery attempt aborts as
	// recovery-bundle-unavailable.
	async ownPreKeyBundle() {
		const pub = (fill) => {
			const out = new Uint8Array(33)
			out[0] = 5
			out.fill(fill, 1)
			return out
		}
		return {
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10), privateKey: new Uint8Array(32).fill(11) } }]
		}
	}

	async identityKeyPair() {
		const out = new Uint8Array(33)
		out[0] = 5
		out.fill(12, 1)
		return { publicKey: out, privateKey: new Uint8Array(32).fill(13) }
	}

	async registrationId() {
		return 4242
	}

	async resetPeer(peerId) {
		this.resetPeerIds.push(peerId)
	}

	async decryptFromGroup(_groupId, senderId, _body) {
		this.decryptGroupSenderIds.push(senderId)
		if (this.failDecrypt) {
			throw new SignalError('signal/decrypt-failed', 'stub: group decrypt failure')
		}

		return this.plaintext
	}

	async decryptFromPeer(peerId, _kind, _body) {
		this.decryptPeerIds.push(peerId)
		if (this.failDecrypt) {
			throw new SignalError('signal/decrypt-failed', 'stub: decrypt failure')
		}

		return this.plaintext
	}

	async processGroupDistribution(_groupId, senderId, _distribution) {
		this.distributionSenderIds.push(senderId)
	}
}

const makeService = (options = {}) => {
	const signal = new StubSignal()
	const port = new FakePort(signal, ME_JID)
	const bus = new TypedBus()
	const events = {
		upserts: [],
		decryptFailures: [],
		escalations: [],
		receiptFailed: [],
		retryNotFound: [],
		lockWatchdog: [],
		distributionFailed: []
	}
	bus.on('messages.upsert', (e) => events.upserts.push(e))
	bus.on('messages.decrypt-failure', (e) => events.decryptFailures.push(e))
	bus.on('messages.decrypt-failure-escalation', (e) => events.escalations.push(e))
	bus.on('messages.receipt-failed', (e) => events.receiptFailed.push(e))
	bus.on('messages.retry-not-found', (e) => events.retryNotFound.push(e))
	bus.on('messages.lock-watchdog', (e) => events.lockWatchdog.push(e))
	bus.on('messages.distribution-failed', (e) => events.distributionFailed.push(e))
	const service = new MessagesService(port, bus, { sleep: instantSleep, ...options })
	service.start()
	return { signal, port, bus, events, service }
}

const incomingFrom = (from, id, extraAttrs = {}) => ({
	tag: 'message',
	attrs: { from, id, type: 'text', ...extraAttrs },
	// Group ciphertext is sender-key ('skmsg') by construction;
	// HB-609 addendum 56 refuses a 1:1 kind on a group stanza.
	content: [{ tag: 'enc', attrs: { v: '2', type: from.endsWith('@g.us') ? 'skmsg' : 'msg' }, content: new Uint8Array([1, 2, 3]) }]
})

// ---- HB-547 -----------------------------------------------------------------

test('HB-547: backoffDelay clamps an oversized base/cap to the 32-bit timer range', () => {
	assert.equal(backoffDelay(0, { baseMs: 3_000_000_000, maxMs: 3_000_000_000 }), MAX_TIMER_MS)
	assert.equal(backoffDelay(0, { baseMs: 3_000_000_000 }), 60_000)
})

test('HB-547: ReconnectTimer schedules the clamped delay, never an overflowing one', () => {
	let fired = 0
	const timer = new ReconnectTimer({ baseMs: 3_000_000_000, maxMs: 3_000_000_000 }, () => {
		fired += 1
	})
	const used = timer.schedule()
	assert.equal(used, MAX_TIMER_MS)
	timer.stop()
	assert.equal(fired, 0)
})

test('HB-547: an oversized lockTimeoutMs does not overflow the per-chat lock wait to ~1ms', async () => {
	const { signal, events, service } = makeService({ lockTimeoutMs: 3_000_000_000 })
	let openGate
	signal.encryptGate = new Promise((resolve) => {
		openGate = resolve
	})
	const first = service.send(B_JID, { text: 'pertama' })
	await waitFor(() => signal.activeEncrypts === 1, 'first send inside encrypt')
	let secondSettled = false
	const second = service.send(B_JID, { text: 'kedua' }).then(
		() => {
			secondSettled = true
		},
		() => {
			secondSettled = true
		}
	)
	await delay(120)
	assert.equal(secondSettled, false, 'the waiter must still be waiting: the huge timeout must not overflow to ~1ms')
	assert.equal(events.lockWatchdog.length, 0)
	openGate()
	await first
	await second
	service.dispose()
})

// ---- HB-548 -----------------------------------------------------------------

test('HB-548: a server-routed group retry receipt (to = own JID, from = group) takes the group branch', async () => {
	const { port, service } = makeService()
	const sent = await service.send(GROUP, { text: 'grup satu' }, { groupMembers: [B_JID] })
	assert.equal(port.to(B_JID).length, 1, 'setup: one distribution to B')
	port.inject({
		tag: 'receipt',
		attrs: { from: GROUP, to: ME_JID, id: sent.id, type: 'retry', participant: B_JID }
	})
	await waitFor(() => port.to(B_JID).length === 2, 'distribution re-sent to B via the group branch')
	service.dispose()
})

// ---- HB-549 -----------------------------------------------------------------

test('HB-549: 1:1 decryption uses the canonical (PN) peer id when the sender arrived under its LID form', async () => {
	const { signal, port, events, service } = makeService()
	port.identity.link(B_JID, B_LID)
	port.inject(incomingFrom(B_LID, 'IN-LID-1'))
	await waitFor(() => events.upserts.length === 1, 'message committed')
	assert.deepEqual(signal.decryptPeerIds, [`${B_ID}.0`], 'decrypt must be keyed by the canonical PN peer id, not the raw LID')
	service.dispose()
})

test('HB-549: group decryption and distribution processing use the canonical sender id', async () => {
	const { signal, port, events, service } = makeService()
	port.identity.link(B_JID, B_LID)
	port.inject(incomingFrom(GROUP, 'IN-GRP-1', { participant: B_LID }))
	await waitFor(() => events.upserts.length === 1, 'group message committed')
	assert.deepEqual(signal.decryptGroupSenderIds, [`${B_ID}.0`])

	signal.plaintext = buildSenderKeyDistributionProto(GROUP, new Uint8Array([7, 7, 7]))
	port.inject(incomingFrom(B_LID, 'IN-DIST-1'))
	await waitFor(() => signal.distributionSenderIds.length === 1, 'distribution processed')
	assert.deepEqual(signal.distributionSenderIds, [`${B_ID}.0`])
	service.dispose()
})

test('HB-549 faset 2: a 1:1 retry receipt from the LID form finds the message stored under the PN chat', async () => {
	const { port, events, service } = makeService()
	const sent = await service.send(B_JID, { text: 'simpan aku' })
	port.identity.link(B_JID, B_LID)
	const before = port.to(B_JID).length
	port.inject({ tag: 'receipt', attrs: { from: B_LID, id: sent.id, type: 'retry' } })
	await waitFor(() => port.to(B_JID).length === before + 1, 're-send delivered to the canonical PN chat')
	assert.equal(events.retryNotFound.length, 0, 'no not-in-store answer: the canonical lookup must hit')
	service.dispose()
})

// ---- HB-555 -----------------------------------------------------------------

test('HB-555: group retry receipts are capped per message; beyond the cap the answer is retry-limit', async () => {
	const { port, events, service } = makeService()
	const sent = await service.send(GROUP, { text: 'grup satu' }, { groupMembers: [B_JID] })
	assert.equal(port.to(B_JID).length, 1, 'setup: one distribution to B')
	for (let i = 0; i < 5; i++) {
		port.inject({
			tag: 'receipt',
			attrs: { from: B_JID, to: GROUP, id: sent.id, type: 'retry', participant: B_JID }
		})
		await waitFor(() => port.to(B_JID).length === 2 + i, `distribution re-send ${i + 1}`)
	}

	port.inject({
		tag: 'receipt',
		attrs: { from: B_JID, to: GROUP, id: sent.id, type: 'retry', participant: B_JID }
	})
	await waitFor(() => events.retryNotFound.length === 1, 'retry-limit event')
	assert.equal(events.retryNotFound[0].reason, 'retry-limit')
	assert.equal(events.retryNotFound[0].chatId, GROUP)
	assert.equal(port.to(B_JID).length, 6, 'no sixth re-send past the cap')
	service.dispose()
})

// ---- HB-556 -----------------------------------------------------------------

test('HB-556: sends that resolve to the same address serialise on one lock, whatever form the caller used', async () => {
	const { signal, port, service } = makeService()
	port.identity.link(B_JID, B_LID)
	signal.encryptGate = delay(40)
	const content = { interactive: { bodyText: 'kartu', buttons: [{ name: 'cta', paramsJson: '{"id":"p1"}' }] } }
	const viaLid = service.send(B_LID, content, { alternateAddress: B_JID })
	const viaPn = service.send(B_JID, content)
	await Promise.all([viaLid, viaPn])
	assert.equal(signal.maxActiveEncrypts, 1, 'both sends resolved to the PN chat and must share its lock')
	service.dispose()
})

// ---- HB-557 -----------------------------------------------------------------

test('HB-557: one send call pins one message id across all its retry attempts', async () => {
	const { port, service } = makeService()
	port.failNextMessageSends = 2
	const stored = await service.send(B_JID, { text: 'coba lagi' })
	assert.equal(port.attempted.length, 3, 'two failures then the successful attempt')
	const ids = port.attempted.map((node) => node.attrs.id)
	assert.ok(ids.every((id) => id === ids[0]), `every attempt must carry the same id, got ${ids.join(', ')}`)
	assert.equal(stored.id, ids[0])
	service.dispose()
})

// ---- HB-561 -----------------------------------------------------------------

test('HB-561: a redelivered committed message re-sends a receipt that failed the first time', async () => {
	const { port, events, service } = makeService()
	port.failReceipts = true
	const node = incomingFrom(B_JID, 'IN-RCPT-1')
	port.inject(node)
	await waitFor(() => events.upserts.length === 1, 'message committed despite the receipt failure')
	assert.equal(events.receiptFailed.length, 1)
	assert.equal(port.receipts().length, 0, 'the receipt never left')

	port.failReceipts = false
	port.inject(node)
	await waitFor(() => port.receipts().length === 1, 'receipt re-sent on redelivery')
	assert.equal(events.upserts.length, 1, 'the redelivery is still deduped: no second commit or announce')
	service.dispose()
})

// ---- HB-562 -----------------------------------------------------------------

test('HB-562: a send holding the per-chat lock past the bound fails with lock-timeout and frees the chat', async () => {
	const { signal, events, service } = makeService({ lockTimeoutMs: 60 })
	let openGate
	signal.encryptGate = new Promise((resolve) => {
		openGate = resolve
	})
	await assert.rejects(
		() => service.send(B_JID, { text: 'macet' }),
		(err) => {
			assert.equal(err.code, 'messages/lock-timeout')
			return true
		}
	)
	assert.ok(events.lockWatchdog.length >= 1, 'the watchdog event fires when the hold bound is exceeded')
	openGate()
	const after = await service.send(B_JID, { text: 'sesudah' })
	assert.ok(after.id, 'the chat is usable again: the expired hold released the lock instead of wedging it')
	service.dispose()
})

// ---- O-1470-A ---------------------------------------------------------------

test('O-1470-A: consecutive decrypt failures escalate at the threshold and the counter resets on success', async () => {
	const { signal, port, events, service } = makeService()
	signal.failDecrypt = true
	for (const id of ['FAIL-1', 'FAIL-2', 'FAIL-3']) {
		port.inject(incomingFrom(B_JID, id))
	}

	await waitFor(() => events.decryptFailures.length === 3, 'three decrypt-failure events')
	// Facet (a) of O-1470-A was DEFERRED in the 3.0.1 batch (a decrypt
	// failure had to produce no receipt of any kind); the owner
	// authorised it on 2026-11-29, changing this pinned expectation:
	// at the threshold crossing the service resets the peer session
	// and publishes ONE retry receipt — a re-send request for the
	// crossing message, not a delivery receipt. No delivery receipt
	// (type-less or read) is ever sent for an uncommitted message,
	// and the first two failures of the run sent nothing.
	await waitFor(() => events.escalations.length >= 1, 'escalation event after consecutive failures')
	assert.equal(events.escalations[0].failures, 3)
	await waitFor(() => port.receipts().length === 1, 'retry receipt after the session reset')
	assert.deepEqual(signal.resetPeerIds, [`${B_ID}.0`], 'the stale session is reset at the crossing')
	const retryReceipts = port.receipts().filter((node) => node.attrs?.type === 'retry')
	assert.equal(retryReceipts.length, 1, 'exactly one retry receipt for the whole run')
	assert.equal(retryReceipts[0].attrs.id, 'FAIL-3', 'the retry receipt names the crossing message')
	assert.equal(
		port.receipts().filter((node) => node.attrs?.type !== 'retry').length,
		0,
		'no delivery receipt for an uncommitted message'
	)

	// A successful decrypt resets the consecutive counter: the next
	// single failure must not escalate.
	signal.failDecrypt = false
	port.inject(incomingFrom(B_JID, 'OK-1'))
	await waitFor(() => events.upserts.length === 1, 'recovery message committed')
	signal.failDecrypt = true
	port.inject(incomingFrom(B_JID, 'FAIL-4'))
	await waitFor(() => events.decryptFailures.length === 4, 'fourth decrypt-failure event')
	assert.equal(events.escalations.length, 1, 'no new escalation: the counter restarted after the success')
	service.dispose()
})
