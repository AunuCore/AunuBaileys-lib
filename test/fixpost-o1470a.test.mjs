// O-1470-A facet (a) regression tests: on a run of consecutive decrypt
// failures from one 1:1 peer that reaches the escalation threshold,
// the service rebuilds the peer session through the provider's
// resetPeer primitive and only then publishes a retry receipt for the
// crossing message — a re-send REQUEST, not a delivery receipt (the
// message was never committed). Below the threshold nothing changes:
// no receipt of any kind, exactly as the pinned pipeline tests demand.
// Facet (a) was deferred in the 3.0.1 batch because it conflicted with
// those pinned tests and spec Bagian 3; the owner authorised changing
// both on 2026-11-29, and this file pins the new semantics.
//
// The signal provider is a scriptable stub: decryptFromPeer fails
// while `failDecrypt` is set, and resetPeer clears it — modelling the
// provider contract, under which a reset drops the stale session so
// the peer's re-send (fresh encryption under the rebuilt session)
// decrypts again.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService, MemoryMessageStore } from '../dist/esm/services/messages.js'

const ME_JID = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const B_ID = '628222'
const GROUP = '120363091111111111@g.us'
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

const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

class StubSignal {
	constructor(order) {
		this.order = order
		this.plaintext = buildOutgoing({ text: 'halo masuk' }).protoBytes
		this.failDecrypt = false
		this.failReset = false
		this.resetPeerIds = []
	}

	async encryptForPeer(_peerId, protoBytes) {
		return { kind: 'msg', body: protoBytes }
	}

	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 2, 3]), keyId: 42 }
	}

	async processPeerBundle() {}

	async processGroupDistribution() {}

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
		this.order.push('reset')
		if (this.failReset) {
			throw new SignalError('reset-unsupported', 'stub: store has no removal surface')
		}

		// The rebuilt session accepts the peer's next delivery again.
		this.failDecrypt = false
	}

	async decryptFromPeer(_peerId, _kind, _body) {
		if (this.failDecrypt) {
			throw new SignalError('decrypt-failed', 'stub: decrypt failure')
		}

		return this.plaintext
	}

	async decryptFromGroup(_groupId, _senderId, _body) {
		if (this.failDecrypt) {
			throw new SignalError('decrypt-failed', 'stub: group decrypt failure')
		}

		return this.plaintext
	}
}

class FakePort {
	constructor(signal, meJid, order) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
		this.meJid = meJid
		this.order = order
	}

	sendNode(node) {
		if (node.tag === 'receipt' && node.attrs?.type === 'retry') {
			this.order.push('retry-receipt')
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

	receipts() {
		return this.sent.filter((node) => node.tag === 'receipt')
	}

	retryReceipts() {
		return this.receipts().filter((node) => node.attrs?.type === 'retry')
	}
}

const makeService = (options = {}) => {
	const order = []
	const signal = new StubSignal(order)
	const port = new FakePort(signal, ME_JID, order)
	const bus = new TypedBus()
	const events = { upserts: [], decryptFailures: [], escalations: [], resetFailed: [], receiptFailed: [] }
	bus.on('messages.upsert', (e) => events.upserts.push(e))
	bus.on('messages.decrypt-failure', (e) => events.decryptFailures.push(e))
	bus.on('messages.decrypt-failure-escalation', (e) => events.escalations.push(e))
	bus.on('messages.session-reset-failed', (e) => events.resetFailed.push(e))
	bus.on('messages.receipt-failed', (e) => events.receiptFailed.push(e))
	const service = new MessagesService(port, bus, { sleep: instantSleep, ...options })
	service.start()
	return { signal, port, bus, events, service, order }
}

const incomingFrom = (from, id, extraAttrs = {}) => ({
	tag: 'message',
	attrs: { from, id, type: 'text', ...extraAttrs },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([1, 2, 3]) }]
})

// ---- (a) the threshold crossing publishes exactly one retry receipt ----------

test('O-1470-A(a): a consecutive decrypt-failure run reaching the threshold resets the peer session, then publishes one retry receipt', async () => {
	const { signal, port, events, service, order } = makeService()
	signal.failDecrypt = true
	port.inject(incomingFrom(B_JID, 'FAIL-1'))
	port.inject(incomingFrom(B_JID, 'FAIL-2'))
	await waitFor(() => events.decryptFailures.length === 2, 'two decrypt-failure events')
	await settle()
	// fix1758 amendment: below the threshold each diverged-chain
	// failure draws its bundled retry receipt (no reset, no
	// escalation — that core is unchanged).
	assert.equal(port.retryReceipts().length, 2, 'below-threshold failures draw bundled retry receipts (fix1758)')
	assert.deepEqual(port.retryReceipts().map((n) => n.attrs.id), ['FAIL-1', 'FAIL-2'])
	assert.equal(signal.resetPeerIds.length, 0, 'below the threshold no session reset is attempted')
	assert.equal(events.escalations.length, 0)

	port.inject(incomingFrom(B_JID, 'FAIL-3'))
	await waitFor(() => port.retryReceipts().length === 3, 'retry receipt at the threshold crossing')
	assert.deepEqual(signal.resetPeerIds, [`${B_ID}.0`], 'the stale 1:1 session is reset for the canonical peer id')
	assert.deepEqual(order, ['retry-receipt', 'retry-receipt', 'reset', 'retry-receipt'], 'below-threshold receipts first; the reset completes before the crossing receipt leaves (fix1758)')
	const retry = port.retryReceipts()[2]
	assert.equal(retry.attrs.id, 'FAIL-3', 'the retry receipt names the undecryptable crossing message')
	assert.equal(retry.attrs.to, B_JID)
	assert.equal(events.upserts.length, 0, 'no failed message was committed')
	assert.equal(service.messageStore.get(B_JID, 'FAIL-3'), undefined)
	service.dispose()
})

// ---- (b) after the rebuild, the peer's redelivery decrypts -------------------

test('O-1470-A(a): after the session rebuild, the redelivery the retry receipt asked for decrypts and commits', async () => {
	const { signal, port, events, service } = makeService()
	signal.failDecrypt = true
	for (const id of ['FAIL-1', 'FAIL-2', 'FAIL-3']) {
		port.inject(incomingFrom(B_JID, id))
	}

	await waitFor(() => port.retryReceipts().length === 3, 'retry receipts published (fix1758: one per lost message)')
	assert.equal(signal.failDecrypt, false, 'the reset rebuilt the session')

	// The peer answers the retry receipt by re-sending FAIL-3, freshly
	// encrypted under the rebuilt session: this time it decrypts.
	port.inject(incomingFrom(B_JID, 'FAIL-3'))
	await waitFor(() => events.upserts.length === 1, 'redelivery committed')
	assert.equal(events.upserts[0].message.content.text, 'halo masuk')
	assert.equal(port.retryReceipts().length, 3, 'no further retry receipt: the redelivery succeeded')
	const deliveries = port.receipts().filter((node) => node.attrs?.type !== 'retry')
	assert.equal(deliveries.length, 1, 'the successful redelivery gets its ordinary delivery receipt after commit')
	assert.equal(deliveries[0].attrs.id, 'FAIL-3')
	service.dispose()
})

// ---- (c) control: the success path is untouched -------------------------------

test('O-1470-A(a) control: a successful decrypt keeps the locked decrypt -> commit -> receipt order and no retry receipt', async () => {
	const order = []
	const signal = new StubSignal(order)
	const port = new FakePort(signal, ME_JID, order)
	const store = new MemoryMessageStore()
	const baseUpsert = store.upsert.bind(store)
	store.upsert = (chatId, message) => {
		order.push('commit')
		baseUpsert(chatId, message)
	}
	const baseSend = port.sendNode.bind(port)
	port.sendNode = (node) => {
		if (node.tag === 'receipt') {
			assert.ok(store.get(B_JID, 'OK-1'), 'receipt attempted before commit')
			order.push('receipt')
		}

		baseSend(node)
	}
	const bus = new TypedBus()
	const upserts = []
	bus.on('messages.upsert', ({ message }) => upserts.push(message))
	const service = new MessagesService(port, bus, { store, sleep: instantSleep })
	service.start()

	port.inject(incomingFrom(B_JID, 'OK-1'))
	await waitFor(() => upserts.length === 1 && order.length === 3, 'upsert event and marker clear')
	// Batch 3.0.25 amendment (HB-698 add. 47): the second
	// commit clears the durable announcePending marker after
	// the announce; the receipt still follows the first commit.
	assert.deepEqual(order, ['commit', 'receipt', 'commit'], 'the locked order is unchanged on the success path')
	assert.equal(port.receipts().length, 1)
	assert.equal(port.receipts()[0].attrs.type, undefined, 'the success receipt is a plain delivery receipt, not a retry request')
	assert.equal(port.retryReceipts().length, 0)
	assert.equal(signal.resetPeerIds.length, 0, 'no session reset on the success path')
	service.dispose()
})

// ---- (d) the pre-existing counter + escalation facet is intact ----------------

test('O-1470-A: the failure counter and escalation event keep their pre-existing semantics', async () => {
	const { signal, port, events, service } = makeService()
	signal.failDecrypt = true
	port.inject(incomingFrom(B_JID, 'F-1'))
	port.inject(incomingFrom(B_JID, 'F-2'))
	await waitFor(() => events.decryptFailures.length === 2, 'two failures')
	await settle()
	assert.equal(events.escalations.length, 0, 'no escalation below the threshold')

	signal.failDecrypt = false
	port.inject(incomingFrom(B_JID, 'OK-1'))
	await waitFor(() => events.upserts.length === 1, 'success committed')

	signal.failDecrypt = true
	port.inject(incomingFrom(B_JID, 'F-3'))
	port.inject(incomingFrom(B_JID, 'F-4'))
	await waitFor(() => events.decryptFailures.length === 4, 'four failures total')
	await settle()
	assert.equal(events.escalations.length, 0, 'the success reset the run: two fresh failures do not escalate')

	port.inject(incomingFrom(B_JID, 'F-5'))
	await waitFor(() => events.escalations.length === 1, 'escalation at the third consecutive failure')
	assert.deepEqual(
		{ chatId: events.escalations[0].chatId, peerId: events.escalations[0].peerId, failures: events.escalations[0].failures },
		{ chatId: B_JID, peerId: `${B_ID}.0`, failures: 3 },
		'the escalation payload is unchanged'
	)
	assert.ok(events.decryptFailures.every((event) => typeof event.code === 'string' && event.code.length > 0))
	service.dispose()
})

// ---- reset failure is observable and withholds the retry receipt --------------

test('O-1470-A(a): a failed session reset surfaces session-reset-failed and no retry receipt is sent', async () => {
	const { signal, port, events, service } = makeService()
	signal.failDecrypt = true
	signal.failReset = true
	for (const id of ['FAIL-1', 'FAIL-2', 'FAIL-3']) {
		port.inject(incomingFrom(B_JID, id))
	}

	await waitFor(() => events.resetFailed.length === 1, 'session-reset-failed event')
	assert.equal(events.resetFailed[0].peerId, `${B_ID}.0`)
	assert.equal(events.resetFailed[0].code, 'signal/reset-unsupported')
	assert.equal(events.escalations.length, 1, 'the escalation event still fires')
	// fix1758 amendment: the two below-threshold receipts already
	// left; the crossing receipt is still withheld when the reset
	// fails — no receipt names FAIL-3.
	assert.equal(port.retryReceipts().length, 2, 'only the below-threshold receipts left (fix1758)')
	assert.ok(port.retryReceipts().every((n) => n.attrs.id !== 'FAIL-3'), 'no crossing receipt: a redelivery cannot be accepted under a session that was not rebuilt')
	service.dispose()
})

// ---- group runs escalate only (resetPeer cannot rebuild sender-key state) -----

test('O-1470-A(a): a group decrypt-failure run escalates but never resets the 1:1 session and sends no retry receipt', async () => {
	const { signal, port, events, service } = makeService()
	signal.failDecrypt = true
	for (const id of ['GFAIL-1', 'GFAIL-2', 'GFAIL-3']) {
		port.inject({
			tag: 'message',
			attrs: { from: GROUP, id, type: 'text', participant: B_JID },
			content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: new Uint8Array([4, 5, 6]) }]
		})
	}

	await waitFor(() => events.escalations.length === 1, 'group escalation')
	await settle()
	assert.equal(signal.resetPeerIds.length, 0, 'resetPeer preserves group sender-key state by contract, so it cannot rebuild what failed')
	assert.equal(port.receipts().length, 0, 'no retry receipt on the group path')
	service.dispose()
})
