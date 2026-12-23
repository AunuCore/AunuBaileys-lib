// Fix batch 3.0.2 — messages regressions:
// - HB-609 addendum 1: the threshold recovery used to reset the peer
//   session FIRST and build the recovery bundle second; when the
//   bundle could not be built (our own signed pre-key corrupt — the
//   HB-608 failure mode), the session was already destroyed and only
//   a BARE receipt went out, wedging the conversation permanently,
//   and recovery armed only at exactly the threshold, so no second
//   attempt ever came. The fix builds the bundle BEFORE the reset
//   (a bundle failure aborts the attempt: no reset, no receipt, the
//   session survives) and re-arms recovery at every multiple of the
//   threshold.
// - Observation K5 (run-1520, HELD): the per-chat lock was released
//   only when the tracked send settled, so a send that never settles
//   (a transport hanging without ever closing) wedged the chat
//   forever — every later send timed out at acquisition. The fix
//   adds an abandon watchdog at 10x the lock bound: the lock is
//   released with an observable 'messages.lock-abandoned' event,
//   while the caller-facing HB-562 semantics (reject at the lock
//   bound, send not cancelled, late settle still commits) are
//   untouched.
//
// Real EngineSignalProviders over in-memory stores, like the HB-609
// tests — stubs cannot model session deletion.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService, MemoryMessageStore } from '../dist/esm/services/messages.js'
import { EngineSignalProvider } from '../dist/esm/signal/index.js'

const A_JID = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const A_ID = '628111'
const B_ID = '628222'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const instantSleep = async () => {}
const settle = () => sleep(40)

const waitFor = async (predicate, label) => {
	for (let i = 0; i < 400; i++) {
		if (predicate()) {
			return
		}

		await sleep(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}

class FakePort {
	constructor(signal, meJid) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
		this.meJid = meJid
	}

	sendNode(node) {
		this.sent.push(node)
	}

	async query() {
		throw new Error('query not used')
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

	retryReceipts() {
		return this.sent.filter((n) => n.tag === 'receipt' && n.attrs?.type === 'retry')
	}

	messagesWithId(id) {
		return this.sent.filter((n) => n.tag === 'message' && n.attrs?.id === id)
	}
}

const bundleFor = async (provider, preKeyStart = 1) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signed = await provider.generateSignedPreKey(1)
	const preKeys = await provider.generatePreKeys(preKeyStart, 1)
	const first = preKeys[0]
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: first.keyId, publicKey: first.keyPair.publicKey }
	}
}

const fromBe = (bytes) => {
	let n = 0
	for (const byte of bytes) {
		n = n * 256 + byte
	}

	return n
}

// The raw 32-byte form a retry-receipt bundle carries (provider keys
// are 33-byte 0x05-prefixed).
const raw32 = (k) => (k.length === 33 && k[0] === 5 ? k.slice(1) : k)
const prefixed = (k) => {
	if (k.length === 33 && k[0] === 5) {
		return k
	}

	const out = new Uint8Array(33)
	out[0] = 5
	out.set(k, 1)
	return out
}

/** Parse a recovery receipt's content back into a PeerPreKeyBundle (the consuming peer's view). */
const bundleFromReceiptContent = (content) => {
	const children = Array.isArray(content) ? content : []
	const registration = children.find((c) => c.tag === 'registration')
	const keys = children.find((c) => c.tag === 'keys')
	assert.ok(registration, 'receipt carries a registration child')
	assert.ok(keys, 'receipt carries a keys child')
	const keysChildren = keys.content
	const identity = keysChildren.find((c) => c.tag === 'identity')
	const skey = keysChildren.find((c) => c.tag === 'skey')
	const prekey = keysChildren.find((c) => c.tag === 'prekey') ?? keysChildren.find((c) => c.tag === 'key')
	assert.ok(identity && skey && prekey, 'keys child carries identity, skey and prekey elements')
	const skeyChildren = skey.content
	const prekeyChildren = prekey.content
	return {
		registrationId: fromBe(registration.content),
		identityKey: prefixed(identity.content),
		signedPreKey: {
			keyId: fromBe(skeyChildren.find((c) => c.tag === 'id').content),
			publicKey: prefixed(skeyChildren.find((c) => c.tag === 'value').content),
			signature: skeyChildren.find((c) => c.tag === 'signature').content
		},
		oneTimePreKey: {
			keyId: fromBe(prekeyChildren.find((c) => c.tag === 'id').content),
			publicKey: prefixed(prekeyChildren.find((c) => c.tag === 'value').content)
		}
	}
}

const makeRig = async () => {
	const a = new EngineSignalProvider()
	const b = new EngineSignalProvider()
	let resets = 0
	const origReset = a.resetPeer.bind(a)
	a.resetPeer = async (...args) => {
		resets += 1
		return origReset(...args)
	}

	// HB-1004 snapshot: the service binds the provider methods it
	// validated at construction, so fault injection installed
	// afterwards is invisible to it. The bundle failure is armed
	// through this delegating wrapper, installed BEFORE the
	// service is constructed; tests toggle the flag instead of
	// replacing the method. Assertions are unchanged.
	const bundleFault = { armed: false }
	const origBundle = a.ownPreKeyBundle.bind(a)
	a.ownPreKeyBundle = async (...args) => {
		if (bundleFault.armed) {
			throw new Error('bundle unavailable')
		}

		return origBundle(...args)
	}

	await a.processPeerBundle(B_ID, await bundleFor(b))
	await b.processPeerBundle(A_ID, await bundleFor(a, 100))
	const port = new FakePort(a, A_JID)
	const bus = new TypedBus()
	const events = { upserts: [], decryptFailures: [], escalations: [], resetFailed: [] }
	bus.on('messages.upsert', ({ message }) => events.upserts.push(message))
	bus.on('messages.decrypt-failure', (e) => events.decryptFailures.push(e))
	bus.on('messages.decrypt-failure-escalation', (e) => events.escalations.push(e))
	bus.on('messages.session-reset-failed', (e) => events.resetFailed.push(e))
	const service = new MessagesService(port, bus, { store: new MemoryMessageStore(), sleep: instantSleep })
	service.start()
	return { a, b, port, bus, events, service, bundleFault, resets: () => resets }
}

const stanzaFromB = async (b, text, id, corrupt = false) => {
	const encrypted = await b.encryptForPeer(A_ID, buildOutgoing({ text }).protoBytes)
	let body = encrypted.body
	if (corrupt) {
		body = new Uint8Array(body)
		body[Math.floor(body.length / 2)] ^= 0xff
	}

	return {
		tag: 'message',
		attrs: { from: B_JID, id, type: 'text' },
		content: [{ tag: 'enc', attrs: { v: '2', type: encrypted.kind }, content: body }],
		_kind: encrypted.kind
	}
}

const encOf = (stanza) => {
	const enc = (Array.isArray(stanza.content) ? stanza.content : []).find((c) => c.tag === 'enc')
	return { type: enc.attrs?.type, body: enc.content }
}

/** Two-way handshake: B->A first message, A->B reply B decrypts, so B->A traffic is msg-type afterwards. */
const steadyState = async (rig) => {
	const { b, port, events, service } = rig
	const first = await stanzaFromB(b, 'halo masuk', 'OK-1')
	port.inject(first)
	await waitFor(() => events.upserts.length === 1, 'handshake first upsert')
	await service.send(B_JID, { text: 'balasan' }, { messageId: 'M0' })
	const enc0 = encOf(port.messagesWithId('M0')[0])
	await b.decryptFromPeer(A_ID, enc0.type, enc0.body)
}

// ---- HB-609 addendum 1 ---------------------------------------------------------

test('HB-609 add.1: a bundle that cannot be built aborts recovery — no reset, no receipt, session survives', async () => {
	const rig = await makeRig()
	const { a, b, port, events, service } = rig
	await steadyState(rig)

	// Fault injection: our own bundle cannot be built (the HB-608
	// failure mode — a corrupt signed pre-key on our side).
	rig.bundleFault.armed = true

	// A genuine first message on B's new chain lands first: a
	// corrupted FIRST message on a provably fresh chain is
	// HB-609 add. 40 territory (invalid-ciphertext, no strike),
	// so the corrupted follow-ups are the genuine strikes this
	// test drives to the escalation threshold.
	port.inject(await stanzaFromB(b, 'pembuka rantai', 'OK-2'))
	await waitFor(() => events.upserts.some((m) => m.id === 'OK-2'), 'genuine first message on the new chain commits')

	for (const id of ['FAIL-1', 'FAIL-2', 'FAIL-3']) {
		port.inject(await stanzaFromB(b, `pesan ${id}`, id, true))
	}

	await waitFor(() => events.resetFailed.length === 1, 'session-reset-failed for the aborted attempt')
	await settle()
	assert.equal(events.resetFailed[0].code, 'messages/recovery-bundle-unavailable')
	assert.equal(events.resetFailed[0].peerId, `${B_ID}.0`, 'HB-1045: the event names the failing device session slot')
	assert.equal(rig.resets(), 0, 'the peer session was NOT destroyed for a bundle we could not build')
	assert.equal(port.retryReceipts().length, 0, 'no bare retry receipt went out')
	assert.equal(events.decryptFailures.length, 3)

	// The surviving session still works: a fresh valid message from
	// the peer decrypts and commits (pre-fix this was the wedge —
	// the session was gone and the re-send could never decrypt).
	const fresh = await stanzaFromB(b, 'masih jalan', 'NEW-1')
	port.inject(fresh)
	await waitFor(() => events.upserts.some((m) => m.id === 'NEW-1'), 'fresh message decrypts under the surviving session')

	rig.bundleFault.armed = false
	service.dispose()
})

test('HB-609 add.1: recovery re-arms at the next threshold multiple and the conversation unwedges', async () => {
	const rig = await makeRig()
	const { a, b, port, events, service } = rig
	await steadyState(rig)

	rig.bundleFault.armed = true

	// Same add. 40 boundary as the sibling test above: the
	// genuine first message on B's new chain commits, so the
	// corrupted follow-ups are genuine strikes.
	port.inject(await stanzaFromB(b, 'pembuka rantai', 'OK-2'))
	await waitFor(() => events.upserts.some((m) => m.id === 'OK-2'), 'genuine first message on the new chain commits')

	// Failures 1-3: recovery attempt at the threshold aborts (bundle).
	// fix1758 amendment: FAIL-1 and FAIL-2 each attempt their
	// below-threshold bundled retry receipt first, and each
	// aborted bundle build surfaces on session-reset-failed —
	// so three aborted attempts, still no reset, no receipt.
	for (const id of ['FAIL-1', 'FAIL-2', 'FAIL-3']) {
		port.inject(await stanzaFromB(b, `pesan ${id}`, id, true))
	}

	await waitFor(() => events.resetFailed.length === 3, 'below-threshold receipt attempts and the threshold attempt all aborted on the bundle')
	// Failures 4-5: no recovery attempt between multiples, but
	// each still attempts its fix1758 receipt and aborts.
	port.inject(await stanzaFromB(b, 'pesan FAIL-4', 'FAIL-4', true))
	port.inject(await stanzaFromB(b, 'pesan FAIL-5', 'FAIL-5', true))
	await waitFor(() => events.decryptFailures.length === 5, 'five failures counted')
	await settle()
	assert.equal(rig.resets(), 0, 'still no reset before the next multiple')
	assert.equal(port.retryReceipts().length, 0, 'still no receipt while the bundle cannot be built')
	assert.equal(events.resetFailed.length, 5, 'one aborted-attempt event per lost message (fix1758)')

	// The bundle heals; failure 6 is the next multiple of the
	// threshold, so recovery runs again — this time to completion.
	rig.bundleFault.armed = false
	port.inject(await stanzaFromB(b, 'pesan FAIL-6', 'FAIL-6', true))
	await waitFor(() => port.retryReceipts().length === 1, 'recovery retry receipt at the second arming')
	await settle()
	assert.equal(rig.resets(), 1, 'exactly one reset, at the re-armed attempt')
	assert.equal(events.resetFailed.length, 5, 'no further reset-failed event once the bundle heals (fix1758: five aborted attempts preceded it)')
	const receipt = port.retryReceipts()[0]
	assert.equal(receipt.attrs.id, 'FAIL-6')
	assert.ok(Array.isArray(receipt.content), 'the re-armed receipt carries session material, not a bare receipt')
	const retryChild = receipt.content.find((c) => c.tag === 'retry')
	assert.equal(retryChild.attrs.count, '1', 'the retry count is the per-message stamp (HB-609 addendum 69), not the failure count')

	// The peer consumes the bundle and resends as pkmsg; it commits.
	const bundle = bundleFromReceiptContent(receipt.content)
	await b.processPeerBundle(A_ID, bundle)
	const resend = await stanzaFromB(b, 'pesan FAIL-6', 'FAIL-6')
	assert.equal(resend._kind, 'pkmsg', 'the resend under the injected bundle is a pre-key message')
	port.inject(resend)
	await waitFor(() => events.upserts.some((m) => m.id === 'FAIL-6'), 'the resent message decrypts and commits')
	service.dispose()
})

// ---- Observation K5 (run-1520): per-chat lock abandon bound -------------------

class HangOnceSignal {
	constructor() {
		this.encryptCalls = 0
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 2, 3]), keyId: 42 }
	}

	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}

	async encryptForPeer(_peerId, protoBytes) {
		this.encryptCalls += 1
		if (this.encryptCalls <= 2) {
			// A transport/encrypt path that hangs without ever
			// settling or closing — the K5 wedge condition.
			// HB-981 addendum 10: the first hang settles by
			// signalCall's thirty-bound ceiling into the
			// retry, whose encrypt hangs too — the abandon
			// now fires at the window the phase expiry
			// lands in, not the second window (a phase
			// settling inside its bound holds the lock
			// through that window instead).
			await new Promise(() => {})
		}

		return { kind: 'msg', body: protoBytes }
	}

	async processPeerBundle() {}

	async decryptFromGroup(_groupId, _senderId, body) {
		return body
	}

	async decryptFromPeer(_peerId, _kind, body) {
		return body
	}

	async processGroupDistribution() {}

	// HB-789 add. 3: the constructor now requires the full
	// receive surface too, not only the send surface; the stub
	// is completed so construction reaches the behaviour under
	// test. Assertions are unchanged.
	async resetPeer() {}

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
}

test('K5: a send that never settles abandons its per-chat lock at 10x the bound; the chat unwedges', async () => {
	const signal = new HangOnceSignal()
	const port = new FakePort(signal, A_JID)
	const bus = new TypedBus()
	const abandoned = []
	bus.on('messages.lock-abandoned', (e) => abandoned.push(e))
	const service = new MessagesService(port, bus, { store: new MemoryMessageStore(), sleep: instantSleep, lockTimeoutMs: 80 })
	service.start()

	// HB-562 caller semantics are untouched: the stuck caller is
	// rejected at the lock bound, and the lock is NOT freed early —
	// a second send still cannot start while the first is in flight.
	await assert.rejects(service.send(B_JID, { text: 'macet' }, { messageId: 'K5-1' }), (err) => err.code === 'messages/lock-timeout')
	await assert.rejects(service.send(B_JID, { text: 'ikut macet' }, { messageId: 'K5-2' }), (err) => err.code === 'messages/lock-timeout')
	assert.equal(signal.encryptCalls, 1, 'serialisation held: the second send never started while the first was in flight')
	assert.equal(abandoned.length, 0, 'no abandon before the abandon bound')

	// HB-981 addendum 10: the hanging encrypt is a noted
	// phase inside its thirty-bound ceiling, so presence
	// holds the lock past the second window; the phase
	// expiry at thirty bounds cancels the credit and the
	// lock is released with an observable event at that
	// window, and the chat accepts sends again.
	for (let i = 0; i < 1200 && abandoned.length === 0; i++) {
		await sleep(5)
	}

	assert.equal(abandoned.length, 1, 'lock-abandoned event at the phase-expiry window')
	assert.equal(abandoned[0].chatId, B_JID)
	assert.ok(abandoned[0].heldMs >= 800, `heldMs ${abandoned[0].heldMs} covers the abandon horizon`)
	const stored = await service.send(B_JID, { text: 'jalan lagi' }, { messageId: 'K5-3' })
	assert.equal(stored.id, 'K5-3')
	assert.equal(signal.encryptCalls, 3, 'the post-abandon send ran its own encrypt')
	assert.ok(service.messageStore.get(B_JID, 'K5-3'), 'the post-abandon send committed')
	service.dispose()
})
