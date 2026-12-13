// fix307-a-receive.test.mjs — Batch A regression tests (receive-side
// retention + dispose): HB-825 (retryCounts eviction must not reset
// the per-message re-send cap), HB-826 (dedup eviction must not
// reprocess redeliveries), HB-609 add. 9 (escalation state —
// parseFailedIds + decryptFailures — must survive cap pressure),
// HB-614 add. 10 (retryBundleInjections eviction must not reset the
// bundle budget), HB-698 add. 9 (noteValidationFailure emits nothing
// after dispose).
//
// The retention fix is two-tier: each capped map keeps an archive
// tier of the same size, so a flood has to exceed BOTH tiers before
// state is forgotten. These tests flood past the primary cap (the
// pre-fix failure point) and assert the state still holds.
//
// Harness follows the fix303/fix305 stub style: TypedBus, a stub
// signal engine over a FakePort, deterministic + offline.
import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const B_PEER = '628222'
// HB-1045: session-addressed surfaces (escalation peerId, reset,
// bundle injection) name the per-device slot; the bare name
// remains the budget key.
const B_SESSION_PEER = '628222.0'

const instantSleep = () => Promise.resolve()
const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))

const waitFor = async (predicate, label, attempts = 4000) => {
	for (let attempt = 0; attempt < attempts; attempt++) {
		if (predicate()) {
			return
		}

		await new Promise((resolve) => setTimeout(resolve, 5))
	}

	throw new Error(`timed out waiting for ${label}`)
}

// The eviction floods below move thousands of stanzas through the
// receive/retry machinery; they legitimately take tens of seconds.
const FLOOD_ATTEMPTS = 40000

class StubSignal {
	constructor() {
		this.bundlePeerIds = []
		this.resetPeerIds = []
		this.decryptPeer = undefined
		this.decryptGate = undefined
	}

	resetPeer(peerId) {
		this.resetPeerIds.push(peerId)
	}

	async encryptForPeer(peerId, plaintext) {
		// HB-1011: encrypt results are validated as { kind, body };
		// the stub's old { type } shape is malformed now.
		return { kind: 'pkmsg', body: plaintext }
	}

	async decryptFromPeer(peerId, kind, body) {
		if (this.decryptGate !== undefined) {
			await this.decryptGate
		}

		if (this.decryptPeer !== undefined) {
			return this.decryptPeer(peerId, kind, body)
		}

		return buildOutgoing({ text: 'masuk' }).protoBytes
	}

	async processPeerBundle(peerId) {
		this.bundlePeerIds.push(peerId)
	}

	async ownPreKeyBundle() {
		// The recovery-bundle shape the real provider returns
		// (fix303 rig): signedPreKey with a keyPair + 64-byte
		// signature, and one-time pre-keys as an array — the flat
		// shape does not survive buildRecoveryReceiptContent's
		// guards, so a stub with it aborts every recovery before
		// resetPeer runs.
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

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 1 }
	}

	async processGroupDistribution() {}

	async encryptForGroup(groupId, plaintext) {
		return plaintext
	}

	async decryptFromGroup() {
		return buildOutgoing({ text: 'grup' }).protoBytes
	}
}

class FakePort {
	constructor(signal, meJid) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.meJid = meJid
		this.sent = []
		this.handlers = new Map()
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

	async query() {
		throw new Error('query is not used by these tests')
	}

	inject(node) {
		for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
			handler(node)
		}
	}

	async sendNode(node) {
		this.sent.push(node)
	}

	async sendNodeTracked(node) {
		this.sent.push(node)
	}

	messagesTo(jid) {
		return this.sent.filter((node) => node.tag === 'message' && node.attrs.to === jid)
	}

	retryReceipts() {
		return this.sent.filter((node) => node.tag === 'receipt' && node.attrs.type === 'retry')
	}
}

const makeStubService = () => {
	const signal = new StubSignal()
	const port = new FakePort(signal, SELF)
	const bus = new TypedBus()
	const events = { upserts: [], decryptFailures: [], escalations: [], retryNotFound: [], budgetExhausted: [] }
	bus.on('messages.upsert', ({ message }) => events.upserts.push(message))
	bus.on('messages.decrypt-failure', (event) => events.decryptFailures.push(event))
	bus.on('messages.decrypt-failure-escalation', (event) => events.escalations.push(event))
	bus.on('messages.retry-not-found', (event) => events.retryNotFound.push(event))
	bus.on('messages.retry-bundle-budget-exhausted', (event) => events.budgetExhausted.push(event))
	const service = new MessagesService(port, bus, { sleep: instantSleep })
	service.start()
	return { signal, port, bus, events, service }
}

// Inbound stanza whose enc body carries its own id as text, so the
// stub decrypt hook can key behaviour per message.
const incomingNode = (from, id) => ({
	tag: 'message',
	attrs: { from, id, type: 'text' },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'pkmsg' }, content: new TextEncoder().encode(id) }]
})

// The bundle shape the fix305 rig uses: a top-level <registration>
// sibling of <keys> (type, identity, signed pre-key, one pre-key).
const beBytes = (value, length) => {
	const bytes = Buffer.alloc(length)
	bytes.writeUIntBE(value, 0, length)
	return new Uint8Array(bytes)
}

const retryBundleChildren = () => [
	{ tag: 'registration', attrs: {}, content: beBytes(4242, 4) },
	{
		tag: 'keys',
		attrs: {},
		content: [
			{ tag: 'type', attrs: {}, content: new Uint8Array([5]) },
			{ tag: 'identity', attrs: {}, content: new Uint8Array(32).fill(7) },
			{
				tag: 'skey',
				attrs: {},
				content: [
					{ tag: 'id', attrs: {}, content: beBytes(1, 3) },
					{ tag: 'value', attrs: {}, content: new Uint8Array(32).fill(8) },
					{ tag: 'signature', attrs: {}, content: new Uint8Array(64).fill(9) }
				]
			},
			{
				tag: 'prekey',
				attrs: {},
				content: [
					{ tag: 'id', attrs: {}, content: beBytes(2, 3) },
					{ tag: 'value', attrs: {}, content: new Uint8Array(32).fill(10) }
				]
			}
		]
	}
]

const bundleReceiptNode = (from, id) => ({
	tag: 'receipt',
	attrs: { from, id, type: 'retry' },
	content: retryBundleChildren()
})

const plainReceiptNode = (from, id) => ({ tag: 'receipt', attrs: { from, id, type: 'retry' } })

// ---- HB-825: the re-send cap survives retryCounts eviction -------------------

test('HB-825: a capped message stays capped after 1000 other entries evict its counter', async () => {
	const { port, events, service } = makeStubService()
	const capped = await service.send(B_JID, { text: 'terbatas' }, { messageId: 'M-CAP' })
	for (let i = 0; i < 5; i++) {
		port.inject(plainReceiptNode(B_JID, capped.id))
	}

	await waitFor(() => port.messagesTo(B_JID).length === 6, 'the original send plus five re-sends left')
	port.inject(plainReceiptNode(B_JID, capped.id))
	await waitFor(() => events.retryNotFound.some((event) => event.reason === 'retry-limit'), 'the sixth receipt hit the cap')

	// Flood: 1000 receipts for 1000 stored messages split across TWO
	// peers (B and C, 500 each) — enough to evict M-CAP's counter
	// from the primary tier entirely. Two chats, not one: a
	// thousand messages in B's chat alone would evict M-CAP's
	// record from the per-chat store (cap 1000) and the final
	// receipt would be answered not-in-store instead of
	// retry-limit; a thousand DISTINCT chats would evict B's chat
	// from the store's chat map (also cap 1000) with the same
	// result. 500 + 500 keeps every store cap intact while the
	// retry-count map still overflows by exactly one entry.
	const floodPeers = []
	const cJid = '628333@s.whatsapp.net'
	for (let i = 0; i < 1000; i++) {
		const peer = i < 500 ? B_JID : cJid
		const flood = await service.send(peer, { text: `banjir ${i}` }, { messageId: `F-${i}` })
		floodPeers.push({ peer, id: flood.id })
	}

	for (const { peer, id } of floodPeers) {
		port.inject(plainReceiptNode(peer, id))
	}

	const totalFrames = () => port.sent.filter((node) => node.tag === 'message').length
	await waitFor(() => totalFrames() === 2006, 'every flood receipt re-sent once', FLOOD_ATTEMPTS)

	const framesBefore = port.messagesTo(B_JID).length
	const limitsBefore = events.retryNotFound.filter((event) => event.reason === 'retry-limit').length
	port.inject(plainReceiptNode(B_JID, capped.id))
	await waitFor(
		() => events.retryNotFound.filter((event) => event.reason === 'retry-limit').length === limitsBefore + 1,
		'the capped message is still answered retry-limit after the flood',
		FLOOD_ATTEMPTS
	)
	assert.equal(port.messagesTo(B_JID).length, framesBefore, 'no sixth re-send escaped after eviction pressure')
	service.dispose()
})

// ---- HB-826: dedup survives its cap ------------------------------------------

test('HB-826: a redelivery is still deduplicated after 10001 other messages evict its key', async () => {
	const { port, events, service } = makeStubService()
	port.inject(incomingNode(B_JID, 'DUP-0'))
	await waitFor(() => events.upserts.length === 1, 'the original delivery committed')

	// The per-sender receive queue holds 500 stanzas; the flood is
	// injected in bursts of 400 and each burst is drained before the
	// next, exactly like a busy but healthy wire would deliver them.
	let committed = 1
	for (let start = 0; start < 10001; start += 400) {
		const burst = Math.min(400, 10001 - start)
		for (let i = 0; i < burst; i++) {
			port.inject(incomingNode(B_JID, `FLOOD-${start + i}`))
		}

		committed += burst
		await waitFor(() => events.upserts.length === committed, `the flood drained to ${committed}`, FLOOD_ATTEMPTS)
	}

	port.inject(incomingNode(B_JID, 'DUP-0'))
	await settle(150)
	assert.equal(events.upserts.length, 10002, 'the redelivery of DUP-0 was deduplicated from the archive tier')
	service.dispose()
})

// ---- HB-609 add. 9 facet A: parseFailedIds survives eviction -----------------

test('HB-609 add. 9: a parse-failed id stays marked after 1000 other parse failures', async () => {
	const { signal, port, events, service } = makeStubService()
	let ratchetConsumed = false
	signal.decryptPeer = (peerId, kind, body) => {
		const id = new TextDecoder().decode(body)
		if (id === 'P-0' && ratchetConsumed) {
			throw new SignalError('decrypt-failed', 'the ratchet state was consumed by the parse attempt')
		}

		// Everything else "decrypts" to bytes that are not a valid
		// message proto — a parse failure, not a decrypt failure.
		return new Uint8Array([0xff, 0xfe, 0xfd, 0xfc, 0xfb])
	}

	port.inject(incomingNode(B_JID, 'P-0'))
	await waitFor(() => events.decryptFailures.length === 1, 'the first parse failure recorded')

	// Bursts of 400 stay under the 500-deep receive queue.
	let recorded = 1
	for (let start = 0; start < 1000; start += 400) {
		const burst = Math.min(400, 1000 - start)
		for (let i = 0; i < burst; i++) {
			port.inject(incomingNode(B_JID, `PF-${start + i}`))
		}

		recorded += burst
		await waitFor(() => events.decryptFailures.length === recorded, `the parse-failure flood drained to ${recorded}`, FLOOD_ATTEMPTS)
	}

	ratchetConsumed = true
	for (let i = 0; i < 3; i++) {
		port.inject(incomingNode(B_JID, 'P-0'))
	}

	await waitFor(() => events.decryptFailures.length === 1004, 'the redeliveries were answered', FLOOD_ATTEMPTS)
	assert.equal(events.escalations.length, 0, 'redeliveries of a parse-failed id never escalate — the mark survived eviction')
	assert.deepEqual(signal.resetPeerIds, [], 'no session reset was triggered')
	assert.equal(port.retryReceipts().length, 0, 'no retry receipt was sent for the parse-failed id')
	service.dispose()
})

// ---- HB-609 add. 9 facet B: decryptFailures strikes survive eviction ---------

test('HB-609 add. 9: decrypt-failure strikes survive a 1000-peer failure flood', async () => {
	const { signal, port, events, service } = makeStubService()
	signal.decryptPeer = () => {
		throw new SignalError('decrypt-failed', 'cannot decrypt')
	}

	port.inject(incomingNode(B_JID, 'S-1'))
	port.inject(incomingNode(B_JID, 'S-2'))
	await waitFor(() => events.decryptFailures.length === 2, 'two strikes recorded for B')
	assert.equal(events.escalations.length, 0)

	// Bursts of 250 keep the live receive-queue count far under its
	// 1000-queue cap while 1000 distinct peers fail once each.
	let recorded = 2
	for (let start = 0; start < 1000; start += 250) {
		for (let i = 0; i < 250; i++) {
			port.inject(incomingNode(`628${10000 + start + i}@s.whatsapp.net`, `X-${start + i}`))
		}

		recorded += 250
		await waitFor(() => events.decryptFailures.length === recorded, `the failure flood drained to ${recorded}`, FLOOD_ATTEMPTS)
	}

	port.inject(incomingNode(B_JID, 'S-3'))
	await waitFor(() => events.escalations.length === 1, 'the third strike from B escalated — its earlier strikes survived', FLOOD_ATTEMPTS)
	assert.equal(events.escalations[0].peerId, B_SESSION_PEER)
	assert.deepEqual(signal.resetPeerIds, [B_SESSION_PEER], 'the escalation reset exactly B')
	service.dispose()
})

// ---- HB-614 add. 10: the bundle budget survives eviction ---------------------

test('HB-614 add. 10: a spent bundle budget stays spent after 1000 other peers evict the counter', async () => {
	const { signal, port, events, service } = makeStubService()
	for (let i = 0; i < 5; i++) {
		port.inject(bundleReceiptNode(B_JID, `DRAIN-${i}`))
	}

	await waitFor(() => signal.bundlePeerIds.filter((id) => id === B_SESSION_PEER).length === 5, 'the budget drained')

	for (let i = 0; i < 1000; i++) {
		port.inject(bundleReceiptNode(`628${20000 + i}@s.whatsapp.net`, `OTHER-${i}`))
	}

	await waitFor(() => events.retryNotFound.length === 1005, 'every receipt was answered', FLOOD_ATTEMPTS)
	port.inject(bundleReceiptNode(B_JID, 'DRAIN-6'))
	await waitFor(() => events.retryNotFound.length === 1006, 'the sixth drain receipt was answered', FLOOD_ATTEMPTS)
	assert.equal(signal.bundlePeerIds.filter((id) => id === B_SESSION_PEER).length, 5, 'no sixth injection — the spent budget survived eviction')
	assert.equal(events.budgetExhausted.filter((event) => event.peerId === B_PEER).length, 1, 'exhaustion was announced once for B')
	service.dispose()
})

// ---- HB-698 add. 9: no validation-failure event after dispose ----------------

test('HB-698 add. 9: a decrypt that lands after dispose emits no decrypt-failure event', async () => {
	const { signal, port, events, service } = makeStubService()
	let releaseDecrypt
	signal.decryptGate = new Promise((resolve) => { releaseDecrypt = resolve })
	signal.decryptPeer = () => {
		throw new SignalError('unsupported-kind', 'engine cannot decrypt this kind')
	}

	port.inject(incomingNode(B_JID, 'LATE-1'))
	await settle()
	service.dispose()
	releaseDecrypt()
	await settle(150)
	assert.equal(events.decryptFailures.length, 0, 'the post-dispose validation failure stayed silent')

	// Control: the same failure before dispose is reported.
	const control = makeStubService()
	control.signal.decryptPeer = () => {
		throw new SignalError('unsupported-kind', 'engine cannot decrypt this kind')
	}

	control.port.inject(incomingNode(B_JID, 'LATE-2'))
	await waitFor(() => control.events.decryptFailures.length === 1, 'the control failure was reported')
	assert.equal(control.events.decryptFailures[0].code, 'signal/unsupported-kind')
	control.service.dispose()
})
