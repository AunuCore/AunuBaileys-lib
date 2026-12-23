// Fix batch R2 — messages regressions:
// - HB-621 + HB-627: redelivery of an already-committed message is
//   caught by dedup BEFORE decrypt (the signal layer consumed the
//   one-time key material on first decrypt), so it re-sends the
//   delivery receipt with zero decrypt-failure events and zero
//   session resets — 1:1 pkmsg, 1:1 msg and group paths.
// - HB-630: the decrypt-failure counter is keyed per (chat, sender),
//   so group-channel failures neither consume the 1:1 recovery
//   arming nor trigger a premature 1:1 reset.
// - HB-609: the threshold recovery retry receipt carries fresh
//   session material (retry / registration / keys built from our
//   own bundle); the peer consumes it, resends as pkmsg, and the
//   conversation is not wedged.
// - HB-614: an inbound retry receipt's <keys>/<registration> bundle
//   is injected via processPeerBundle before the re-send; with no
//   session and no bundle the answer is an observable
//   'messages.retry-unresolvable', not a burned cap + dead-letter.
// - HB-623: a mediaretry receipt emits 'messages.media-update' with
//   the parsed <rmr> fields instead of the generic receipt update.
// - HB-634: send() pins the messageSecret next to the pinned id, so
//   every retry attempt stamps the same secret the committed record
//   stores.
//
// Real EngineSignalProviders over in-memory stores are used for the
// session tests (HB-609/HB-614/HB-621/HB-627/HB-630) — stubs cannot
// model session deletion or one-time key consumption.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { TransportError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService, MemoryMessageStore } from '../dist/esm/services/messages.js'
import { parseMessageProto } from '../dist/esm/services/message-proto.js'
import { EngineSignalProvider } from '../dist/esm/signal/index.js'

const A_JID = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const A_ID = '628111'
const B_ID = '628222'
const GROUP = '120363@g.us'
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

	deliveryReceiptsWithId(id) {
		return this.sent.filter((n) => n.tag === 'receipt' && n.attrs?.id === id && n.attrs?.type === undefined)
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

const be = (n, bytes) => {
	const out = new Uint8Array(bytes)
	for (let i = bytes - 1; i >= 0; i--) {
		out[i] = n & 0xff
		n = Math.floor(n / 256)
	}

	return out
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

/** A retry receipt carrying a well-formed bundle in the recorded shape (one-time pre-key under a `key` element). */
const bundleReceipt = (from, id, bundle) => ({
	tag: 'receipt',
	attrs: { from, id, type: 'retry' },
	content: [
		{ tag: 'retry', attrs: { count: '2', id, t: '1700000000', v: '1', error: '0' } },
		{ tag: 'registration', attrs: {}, content: be(bundle.registrationId, 4) },
		{
			tag: 'keys',
			attrs: {},
			content: [
				{ tag: 'type', attrs: {}, content: new Uint8Array([5]) },
				{ tag: 'identity', attrs: {}, content: raw32(bundle.identityKey) },
				{
					tag: 'skey',
					attrs: {},
					content: [
						{ tag: 'id', attrs: {}, content: be(bundle.signedPreKey.keyId, 3) },
						{ tag: 'value', attrs: {}, content: raw32(bundle.signedPreKey.publicKey) },
						{ tag: 'signature', attrs: {}, content: bundle.signedPreKey.signature }
					]
				},
				{
					tag: 'key',
					attrs: {},
					content: [
						{ tag: 'id', attrs: {}, content: be(bundle.oneTimePreKey.keyId, 3) },
						{ tag: 'value', attrs: {}, content: raw32(bundle.oneTimePreKey.publicKey) }
					]
				}
			]
		}
	]
})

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

	await a.processPeerBundle(B_ID, await bundleFor(b))
	await b.processPeerBundle(A_ID, await bundleFor(a, 100))
	const port = new FakePort(a, A_JID)
	const bus = new TypedBus()
	const events = {
		upserts: [],
		decryptFailures: [],
		escalations: [],
		resetFailed: [],
		receiptFailed: [],
		retryNotFound: [],
		retryUnresolvable: [],
		mediaUpdate: [],
		receiptUpdate: []
	}
	bus.on('messages.upsert', ({ message }) => events.upserts.push(message))
	bus.on('messages.decrypt-failure', (e) => events.decryptFailures.push(e))
	bus.on('messages.decrypt-failure-escalation', (e) => events.escalations.push(e))
	bus.on('messages.session-reset-failed', (e) => events.resetFailed.push(e))
	bus.on('messages.receipt-failed', (e) => events.receiptFailed.push(e))
	bus.on('messages.retry-not-found', (e) => events.retryNotFound.push(e))
	bus.on('messages.retry-unresolvable', (e) => events.retryUnresolvable.push(e))
	bus.on('messages.media-update', (e) => events.mediaUpdate.push(e))
	bus.on('message-receipt.update', (e) => events.receiptUpdate.push(e))
	const service = new MessagesService(port, bus, { store: new MemoryMessageStore(), sleep: instantSleep })
	service.start()
	return { a, b, port, bus, events, service, resets: () => resets }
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

const tryDecryptOnB = async (b, stanza) => {
	const { type, body } = encOf(stanza)
	try {
		await b.decryptFromPeer(A_ID, type, body)
		return 'DECRYPTED'
	} catch (err) {
		return `THROW:${err.code ?? err.message}`
	}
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

// ---- HB-621: pkmsg redelivery ------------------------------------------------

// Batch 3.0.25 amendment (HB-561 add. 1): a redelivery of an
// already-receipted id no longer re-sends the confirmed
// receipt; the no-failure/no-reset guarantees are unchanged.
test('HB-621: redelivering a committed pkmsg 3x counts no failure, resets nothing, re-sends no receipt', async () => {
	const rig = await makeRig()
	const { b, port, events, service } = rig
	const m1 = await stanzaFromB(b, 'pesan satu', 'M1')
	assert.equal(m1._kind, 'pkmsg', 'setup: the first B->A message is a pre-key message')
	port.inject(m1)
	await waitFor(() => events.upserts.length === 1, 'M1 committed')
	assert.equal(port.deliveryReceiptsWithId('M1').length, 1, 'first delivery receipted once')

	for (let i = 0; i < 3; i++) {
		port.inject(m1)
	}

	await settle()
	assert.equal(port.deliveryReceiptsWithId('M1').length, 1, 'the confirmed receipt is not re-sent on redelivery')
	assert.equal(events.decryptFailures.length, 0, 'a redelivery is not a decrypt failure')
	assert.equal(events.escalations.length, 0)
	assert.equal(rig.resets(), 0, 'the healthy session is never reset')
	assert.equal(port.retryReceipts().length, 0, 'no retry receipt for a committed message')
	assert.equal(events.upserts.length, 1, 'no reprocessing, no second commit')

	const m2 = await stanzaFromB(b, 'pesan dua', 'M2')
	port.inject(m2)
	await waitFor(() => events.upserts.length === 2, 'a fresh message still decrypts after the redeliveries')
	service.dispose()
})

// ---- HB-627: msg + group redelivery -------------------------------------------

test('HB-627: redelivering a committed msg-type message 3x takes the dedup branch; the session stays healthy', async () => {
	const rig = await makeRig()
	const { b, port, events, service } = rig
	await steadyState(rig)
	const m1 = await stanzaFromB(b, 'pesan satu', 'M1')
	assert.equal(m1._kind, 'msg', 'setup: steady-state traffic is msg-type')
	port.inject(m1)
	await waitFor(() => events.upserts.length === 2, 'M1 committed')
	assert.equal(port.deliveryReceiptsWithId('M1').length, 1)

	for (let i = 0; i < 3; i++) {
		port.inject(m1)
	}

	await settle()
	assert.equal(port.deliveryReceiptsWithId('M1').length, 1, 'HB-561 add. 1: the confirmed receipt is not re-sent')
	assert.equal(events.decryptFailures.length, 0, 'zero decrypt-failure events for legitimate redeliveries')
	assert.equal(events.escalations.length, 0)
	assert.equal(rig.resets(), 0, 'zero resets of the healthy session')
	assert.equal(port.retryReceipts().length, 0)
	assert.equal(events.upserts.length, 2)

	const m2 = await stanzaFromB(b, 'pesan dua', 'M2')
	port.inject(m2)
	await waitFor(() => events.upserts.length === 3, 'a fresh message decrypts normally afterwards')
	service.dispose()
})

test('HB-627 (group): redelivering a committed group ciphertext produces no failure events and no second receipt', async () => {
	const rig = await makeRig()
	const { a, b, port, events, service } = rig
	const dist = await b.createGroupSession(GROUP)
	await a.processGroupDistribution(GROUP, B_ID, dist.distributionMessage)
	const groupStanza = async (text, id) => ({
		tag: 'message',
		attrs: { from: GROUP, participant: B_JID, id },
		content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: await b.encryptForGroup(GROUP, buildOutgoing({ text }).protoBytes) }]
	})

	const g1 = await groupStanza('grup satu', 'G1')
	port.inject(g1)
	await waitFor(() => events.upserts.length === 1, 'G1 committed')
	assert.equal(port.deliveryReceiptsWithId('G1').length, 1)

	for (let i = 0; i < 3; i++) {
		port.inject(g1)
	}

	await settle()
	assert.equal(port.deliveryReceiptsWithId('G1').length, 1, 'HB-561 add. 1: the confirmed receipt is not re-sent')
	assert.equal(events.decryptFailures.length, 0, 'no decrypt-failure events for a committed group redelivery')
	assert.equal(events.escalations.length, 0)
	assert.equal(rig.resets(), 0)
	assert.equal(events.upserts.length, 1, 'no reprocessing')

	const g2 = await groupStanza('grup dua', 'G2')
	port.inject(g2)
	await waitFor(() => events.upserts.length === 2, 'a fresh group message still decrypts')
	service.dispose()
})

// ---- HB-630: per-(chat, sender) failure counter --------------------------------

const counterScenario = async (groupMode, nGroup, nCorrupt11) => {
	const rig = await makeRig()
	const { a, b, port, events, service } = rig
	await steadyState(rig)
	const dist = await b.createGroupSession(GROUP)
	await a.processGroupDistribution(GROUP, B_ID, dist.distributionMessage)
	const groupStanza = async (text, id) => ({
		tag: 'message',
		attrs: { from: GROUP, participant: B_JID, id },
		content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: await b.encryptForGroup(GROUP, buildOutgoing({ text }).protoBytes) }]
	})

	if (groupMode === 'redeliver') {
		const g1 = await groupStanza('grup satu', 'G1')
		port.inject(g1)
		await waitFor(() => events.upserts.length === 2, 'G1 committed')
		for (let i = 0; i < nGroup; i++) {
			port.inject(g1)
		}

		// HB-561 add. 1: redeliveries of the receipted id send
		// no further receipt; settle lets them drain.
		await settle()
		assert.equal(port.deliveryReceiptsWithId('G1').length, 1, 'group redeliveries draw no second receipt')
	} else {
		// Corrupted (never committed) group ciphertexts: genuine
		// group-channel failures that DO enter the counter — under
		// the group key, not the 1:1 key.
		for (let i = 1; i <= nGroup; i++) {
			const good = await groupStanza(`grup rusak ${i}`, `GBAD-${i}`)
			const badBody = new Uint8Array(good.content[0].content)
			badBody[badBody.length - 1] ^= 0x01
			const before = events.decryptFailures.length
			port.inject({ ...good, content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: badBody }] })
			await waitFor(() => events.decryptFailures.length === before + 1, `group failure ${i}`)
		}
	}

	await settle()
	const corrupt11 = async (count) => {
		// A genuine first message on B's new chain lands first:
		// a corrupted FIRST message on a provably fresh chain is
		// HB-609 add. 40 territory (invalid-ciphertext, no
		// strike), so the corrupted follow-ups are the genuine
		// 1:1 strikes these scenarios count.
		port.inject(await stanzaFromB(b, 'pembuka rantai', 'OK-2'))
		await waitFor(() => events.upserts.some((m) => m.id === 'OK-2'), 'genuine first message on the new chain commits')
		for (let i = 1; i <= count; i++) {
			const before = events.decryptFailures.length
			port.inject(await stanzaFromB(b, `rusak ${i}`, `BAD-${i}`, true))
			await waitFor(() => events.decryptFailures.length === before + 1, `corrupt 1:1 #${i}`)
			await settle()
		}
	}

	await corrupt11(nCorrupt11)
	await settle()
	return rig
}

test('HB-630 WEDGE (redeliveries): 3 group redeliveries + 2 corrupted 1:1 do not reset; the 3rd corrupted 1:1 does', async () => {
	const rig = await counterScenario('redeliver', 3, 2)
	const { b, port, events, service } = rig
	assert.equal(rig.resets(), 0, 'group redeliveries must not consume the 1:1 recovery arming')
	// fix1758 amendment: each corrupted 1:1 below the threshold
	// draws its own bundled retry receipt (no reset); the group
	// redeliveries draw none.
	assert.equal(port.retryReceipts().length, 2, 'one retry receipt per lost 1:1 message, none for the group channel (fix1758)')
	const before = events.decryptFailures.length
	port.inject(await stanzaFromB(b, 'rusak 3', 'BAD-3', true))
	await waitFor(() => events.decryptFailures.length === before + 1, 'third corrupt 1:1')
	await waitFor(() => port.retryReceipts().length === 3, 'recovery fires on the third genuine 1:1 failure')
	assert.equal(rig.resets(), 1, 'exactly one reset')
	service.dispose()
})

test('HB-630 WEDGE (corrupt group): 3 group-channel failures + 2 corrupted 1:1 do not reset; the 3rd corrupted 1:1 does', async () => {
	const rig = await counterScenario('corrupt', 3, 2)
	const { b, port, events, service } = rig
	assert.equal(events.decryptFailures.length, 5, 'all five failures were counted — on separate channel keys')
	assert.equal(rig.resets(), 0, 'group failures alone never reset the 1:1 session')
	// fix1758 amendment: the two corrupted 1:1 messages each drew
	// a below-threshold bundled retry receipt; group failures none.
	assert.equal(port.retryReceipts().length, 2, 'one retry receipt per lost 1:1 message, none for the group channel (fix1758)')
	const before = events.decryptFailures.length
	port.inject(await stanzaFromB(b, 'rusak 3', 'BAD-3', true))
	await waitFor(() => events.decryptFailures.length === before + 1, 'third corrupt 1:1')
	await waitFor(() => port.retryReceipts().length === 3, 'recovery fires on the third genuine 1:1 failure')
	assert.equal(rig.resets(), 1, 'exactly one reset')
	service.dispose()
})

test('HB-630 PREMATURE: 2 group-channel failures + 1 corrupted 1:1 do NOT reset', async () => {
	const rig = await counterScenario('corrupt', 2, 1)
	const { port, service } = rig
	assert.equal(rig.resets(), 0, 'one genuine 1:1 failure is below the 3-strike threshold')
	// fix1758 amendment: the single corrupted 1:1 drew its
	// below-threshold bundled retry receipt; still no reset.
	assert.equal(port.retryReceipts().length, 1, 'one retry receipt for the lost 1:1 message (fix1758)')
	service.dispose()
})

test('HB-630 CONTROL: 3 corrupted 1:1 ciphertexts reset exactly once and publish a retry receipt per lost message (fix1758)', async () => {
	const rig = await counterScenario('corrupt', 0, 3)
	const { port, service } = rig
	assert.equal(rig.resets(), 1)
	// fix1758 amendment: receipts at failures 1 and 2 (below
	// threshold, no reset) plus the threshold recovery receipt.
	assert.equal(port.retryReceipts().length, 3, 'one retry receipt per lost message (fix1758)')
	service.dispose()
})

// ---- HB-609: recovery receipt carries fresh session material -------------------

test('HB-609: the threshold recovery receipt carries a parseable bundle; the peer resends as pkmsg and the chat unwedges', async () => {
	const rig = await makeRig()
	const { a, b, port, events, service } = rig
	await steadyState(rig)
	// Same add. 40 boundary as the HB-630 scenarios: the genuine
	// first message on B's new chain commits, so the corrupted
	// follow-ups are the three genuine strikes.
	port.inject(await stanzaFromB(b, 'pembuka rantai', 'OK-2'))
	await waitFor(() => events.upserts.some((m) => m.id === 'OK-2'), 'genuine first message on the new chain commits')
	for (const id of ['FAIL-1', 'FAIL-2', 'FAIL-3']) {
		port.inject(await stanzaFromB(b, `pesan ${id}`, id, true))
	}

	// fix1758 amendment: FAIL-1 and FAIL-2 each drew a
	// below-threshold bundled retry receipt; FAIL-3 draws the
	// threshold recovery receipt after the single reset.
	await waitFor(() => port.retryReceipts().length === 3, 'one retry receipt per lost message, threshold receipt last (fix1758)')
	await settle()
	assert.equal(rig.resets(), 1, 'exactly one session reset, before the threshold receipt')
	assert.equal(events.decryptFailures.length, 3)
	const receipt = port.retryReceipts()[2]
	assert.equal(receipt.attrs.id, 'FAIL-3')
	assert.ok(Array.isArray(receipt.content), 'the recovery receipt is NOT bare: it carries session material')
	const retryChild = receipt.content.find((c) => c.tag === 'retry')
	assert.ok(retryChild, 'receipt carries a <retry> child')
	assert.equal(retryChild.attrs.count, '1', 'the retry count is the per-message stamp (HB-609 addendum 69), not the failure count')
	assert.equal(retryChild.attrs.id, 'FAIL-3')

	// The peer consumes the bundle exactly as a conforming peer
	// does: inject it as a fresh session, then resend as pkmsg.
	const bundle = bundleFromReceiptContent(receipt.content)
	assert.equal(bundle.registrationId, await a.registrationId(), 'the registration child carries our registration id')
	await b.processPeerBundle(A_ID, bundle)
	const resend = await stanzaFromB(b, 'pesan FAIL-3', 'FAIL-3')
	assert.equal(resend._kind, 'pkmsg', 'the resend under the injected bundle is a pre-key message')
	port.inject(resend)
	await waitFor(() => events.upserts.some((m) => m.id === 'FAIL-3'), 'the resent message decrypts and commits')

	const fresh = await stanzaFromB(b, 'pesan segar', 'NEW-1')
	port.inject(fresh)
	await waitFor(() => events.upserts.some((m) => m.id === 'NEW-1'), 'a following fresh message also decrypts (no wedge)')
	assert.equal(events.decryptFailures.length, 3, 'no further failures after recovery')
	assert.equal(rig.resets(), 1, 'no second reset')
	service.dispose()
})

// ---- HB-614: inbound retry receipts ---------------------------------------------

test('HB-614 P1: a retry receipt carrying a bundle after the peer lost its session is answered with a decryptable pkmsg resend', async () => {
	const rig = await makeRig()
	const { b, port, service } = rig
	await steadyState(rig)
	await service.send(B_JID, { text: 'pesan satu' }, { messageId: 'M1' })
	assert.equal(await tryDecryptOnB(b, port.messagesWithId('M1')[0]), 'DECRYPTED', 'control: the original send decrypts')

	await b.resetPeer(A_ID)
	port.inject(bundleReceipt(B_JID, 'M1', await bundleFor(b, 500)))
	await waitFor(() => port.messagesWithId('M1').length === 2, 'M1 resent')
	const resend = port.messagesWithId('M1')[1]
	assert.equal(encOf(resend).type, 'pkmsg', 'the resend is a pre-key message under the fresh session')
	assert.equal(await tryDecryptOnB(b, resend), 'DECRYPTED', 'the peer can decrypt the resend')
	service.dispose()
})

test('HB-614 P3: a well-formed bundle receipt rebuilds the session — the resend and the next fresh send are both readable', async () => {
	const rig = await makeRig()
	const { b, port, service } = rig
	await steadyState(rig)
	await service.send(B_JID, { text: 'pesan tiga' }, { messageId: 'M3' })
	assert.equal(await tryDecryptOnB(b, port.messagesWithId('M3')[0]), 'DECRYPTED')

	await b.resetPeer(A_ID)
	port.inject(bundleReceipt(B_JID, 'M3', await bundleFor(b, 500)))
	await waitFor(() => port.messagesWithId('M3').length === 2, 'M3 resent')
	const resend = port.messagesWithId('M3')[1]
	assert.equal(encOf(resend).type, 'pkmsg', 'resend is pkmsg: the bundle was injected first')
	assert.equal(await tryDecryptOnB(b, resend), 'DECRYPTED')

	await service.send(B_JID, { text: 'pesan empat' }, { messageId: 'M4' })
	assert.equal(await tryDecryptOnB(b, port.messagesWithId('M4')[0]), 'DECRYPTED', 'the next fresh send is readable too')
	service.dispose()
})

test('HB-614 P2: no session and no bundle — observable unresolvable event, no dead-letter, message stays resendable', async () => {
	const rig = await makeRig()
	const { a, b, port, events, service } = rig
	await steadyState(rig)
	await service.send(B_JID, { text: 'pesan dua' }, { messageId: 'M2' })
	assert.equal(await tryDecryptOnB(b, port.messagesWithId('M2')[0]), 'DECRYPTED')

	// HB-1045: the session lives in the per-device slot — model
	// total session loss by resetting every candidate.
	await a.resetPeer(`${B_ID}.0`)
	await a.resetPeer(B_ID)
	port.inject({ tag: 'receipt', attrs: { from: B_JID, id: 'M2', type: 'retry' } })
	await waitFor(() => events.retryUnresolvable.length === 1, 'unresolvable event')
	await settle()
	assert.deepEqual(
		{ chatId: events.retryUnresolvable[0].chatId, messageId: events.retryUnresolvable[0].messageId, peerId: events.retryUnresolvable[0].peerId },
		// HB-1045: the event names the per-device session slot.
		{ chatId: B_JID, messageId: 'M2', peerId: `${B_ID}.0` }
	)
	assert.equal(service.deadLetters().length, 0, 'no dead-letter was recorded for the unresolvable resend')
	assert.equal(port.messagesWithId('M2').length, 1, 'no resend stanza left')
	assert.ok(service.messageStore.get(B_JID, 'M2'), 'the stored message is still there')

	// The cap was not burned: a later receipt WITH a bundle is
	// still answered, and the resend decrypts at the peer.
	port.inject(bundleReceipt(B_JID, 'M2', await bundleFor(b, 700)))
	await waitFor(() => port.messagesWithId('M2').length === 2, 'M2 resent once a bundle arrives')
	assert.equal(encOf(port.messagesWithId('M2')[1]).type, 'pkmsg')
	assert.equal(await tryDecryptOnB(b, port.messagesWithId('M2')[1]), 'DECRYPTED')
	service.dispose()
})

test('HB-614: a malformed bundle is ignored and the existing resend path runs (never throws)', async () => {
	const rig = await makeRig()
	const { b, port, service } = rig
	await steadyState(rig)
	await service.send(B_JID, { text: 'pesan lima' }, { messageId: 'M5' })
	const malformed = bundleReceipt(B_JID, 'M5', await bundleFor(b, 900))
	// Corrupt the identity element into a non-key length.
	malformed.content[2].content[1].content = new Uint8Array([1, 2, 3])
	port.inject(malformed)
	await waitFor(() => port.messagesWithId('M5').length === 2, 'resend still happens under the existing session')
	assert.equal(encOf(port.messagesWithId('M5')[1]).type, 'msg', 'malformed bundle ignored: resend under the existing session')
	assert.equal(await tryDecryptOnB(b, port.messagesWithId('M5')[1]), 'DECRYPTED')
	service.dispose()
})

// ---- HB-623: mediaretry receipts --------------------------------------------------

test('HB-623: a mediaretry receipt emits messages.media-update with the parsed <rmr> fields, not the generic update', async () => {
	// HB-789 add. 2: the constructor refuses a port whose signal
	// provider lacks the send surface — this test only exercises
	// receipts, so the stub implements the four methods as unused.
	const unusedSignal = {
		async encryptForPeer() {
			throw new Error('unused')
		},
		async encryptForGroup() {
			throw new Error('unused')
		},
		async createGroupSession() {
			throw new Error('unused')
		},
		async processPeerBundle() {},
		// HB-789 add. 3: the constructor now requires the full
		// receive surface too; complete the stub (unused here).
		async decryptFromPeer() {
			throw new Error('unused')
		},
		async decryptFromGroup() {
			throw new Error('unused')
		},
		async processGroupDistribution() {},
		async resetPeer() {},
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
		},
		async identityKeyPair() {
			const out = new Uint8Array(33)
			out[0] = 5
			out.fill(12, 1)
			return { publicKey: out, privateKey: new Uint8Array(32).fill(13) }
		},
		async registrationId() {
			return 4242
		}
	}
	const port = new FakePort(unusedSignal, A_JID)
	const bus = new TypedBus()
	const seen = { mediaUpdate: [], receiptUpdate: [], retryNotFound: [] }
	bus.on('messages.media-update', (e) => seen.mediaUpdate.push(e))
	bus.on('message-receipt.update', (e) => seen.receiptUpdate.push(e))
	bus.on('messages.retry-not-found', (e) => seen.retryNotFound.push(e))
	const service = new MessagesService(port, bus, { sleep: instantSleep })
	service.start()

	port.inject({
		tag: 'receipt',
		attrs: { from: B_JID, to: A_JID, id: 'MSG-MEDIA-1', type: 'mediaretry' },
		content: [{ tag: 'rmr', attrs: { jid: B_JID }, content: new Uint8Array([9, 9, 9]) }]
	})
	await waitFor(() => seen.mediaUpdate.length === 1, 'media-update for the mediaretry receipt')
	const update = seen.mediaUpdate[0].updates[0]
	assert.equal(update.id, 'MSG-MEDIA-1', 'the update carries the message id')
	assert.equal(update.chatId, B_JID)
	assert.equal(update.jid, B_JID, 'the <rmr> jid attribute is carried')
	assert.deepEqual([...update.rmrData], [9, 9, 9], 'the <rmr> content bytes are carried')
	assert.equal(seen.receiptUpdate.length, 0, 'mediaretry no longer falls through to the generic receipt update')

	port.inject({ tag: 'receipt', attrs: { from: B_JID, to: A_JID, id: 'MSG-MEDIA-2', type: 'mediaretry' } })
	await waitFor(() => seen.mediaUpdate.length === 2, 'a bare mediaretry still emits the event')
	assert.equal(seen.mediaUpdate[1].updates[0].id, 'MSG-MEDIA-2', 'the bare form carries the minimal payload (the id)')

	// Malformed <rmr> (non-node child, string content): still the
	// event with the id, never a throw.
	port.inject({
		tag: 'receipt',
		attrs: { from: B_JID, to: A_JID, id: 'MSG-MEDIA-3', type: 'mediaretry' },
		content: [null, { tag: 'rmr', attrs: {}, content: 'not-bytes' }]
	})
	await waitFor(() => seen.mediaUpdate.length === 3, 'media-update survives a malformed <rmr>')
	assert.equal(seen.mediaUpdate[2].updates[0].id, 'MSG-MEDIA-3')

	// Control: a normal retry receipt still takes the retry path.
	port.inject({ tag: 'receipt', attrs: { from: B_JID, id: 'MSG-UNKNOWN-1', type: 'retry' } })
	await waitFor(() => seen.retryNotFound.length === 1, 'retry control still answered not-in-store')
	assert.equal(seen.mediaUpdate.length, 3, 'the retry control does not emit media-update')
	service.dispose()
})

// ---- HB-634: the send secret is pinned across attempts ---------------------------

test('HB-634: a transient failure after the frame was recorded retries with the SAME secret; the committed record matches', async () => {
	// Passthrough signal stub: the proto bytes ARE the frame body,
	// so each recorded frame's stamped secret can be parsed back.
	const passthrough = {
		async encryptForPeer(_peerId, protoBytes) {
			return { kind: 'msg', body: protoBytes }
		},
		async processPeerBundle() {},
		async resetPeer() {},
		async decryptFromPeer() {
			throw new Error('unused')
		},
		async createGroupSession() {
			throw new Error('unused')
		},
		async processGroupDistribution() {},
		async encryptForGroup() {
			throw new Error('unused')
		},
		async decryptFromGroup() {
			throw new Error('unused')
		},
		// HB-789 add. 3: the constructor now requires the full
		// receive surface too; complete the stub (unused here).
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
		},
		async identityKeyPair() {
			const out = new Uint8Array(33)
			out[0] = 5
			out.fill(12, 1)
			return { publicKey: out, privateKey: new Uint8Array(32).fill(13) }
		},
		async registrationId() {
			return 4242
		}
	}
	const frames = []
	let failFirstTracked = true
	const port = new FakePort(passthrough, A_JID)
	port.sendNodeTracked = async (node) => {
		frames.push(node)
		if (failFirstTracked) {
			failFirstTracked = false
			// The frame was recorded (it may well have reached the
			// peer) and only then the send failed transiently.
			throw new TransportError('send-failed', 'scripted transient failure after the frame left')
		}
	}
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, { store: new MemoryMessageStore(), sleep: instantSleep })
	service.start()

	const content = { interactive: { bodyText: 'Pilih', buttons: [{ name: 'cta', paramsJson: '{"id":"x"}' }] } }
	const stored = await service.send(B_JID, content, { messageId: 'BIZ-1' })
	assert.equal(frames.length, 2, 'one failed attempt plus the successful retry')
	const secrets = frames.map((frame) => {
		const enc = frame.content.find((c) => c.tag === 'enc')
		return parseMessageProto(enc.content).messageSecret
	})
	assert.ok(secrets[0] instanceof Uint8Array, 'the first recorded frame carries a stamped secret')
	assert.deepEqual(secrets[1], secrets[0], 'the second attempt stamps the SAME secret as the first')
	assert.deepEqual(stored.messageSecret, secrets[0], 'the committed record stores the secret the first frame carried')

	// Text control: no secret anywhere.
	frames.length = 0
	failFirstTracked = true
	const textStored = await service.send(B_JID, { text: 'halo' }, { messageId: 'TXT-1' })
	assert.equal(frames.length, 2)
	for (const frame of frames) {
		const enc = frame.content.find((c) => c.tag === 'enc')
		assert.equal(parseMessageProto(enc.content).messageSecret, undefined, 'a text frame carries no secret')
	}

	assert.equal(textStored.messageSecret, undefined, 'the text record stores no secret')
	service.dispose()
})
