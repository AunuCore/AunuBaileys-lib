// fix308-a-receive.test.mjs — Batch A regression tests for release
// 3.0.8 (receive-side):
// - HB-609 add. 10: commitFailedIds is two-tier now — a commit-failed
//   id stays recognised after a flood of newer commit failures evicts
//   it from the primary tier, so its redeliveries never count towards
//   escalation (the HB-700 hole reopening under cap pressure).
// - HB-609 add. 12: a 1:1 enc stanza with NO type attribute is a
//   pre-decrypt validation failure ('signal/unsupported-kind'),
//   never a session strike — a valid pkmsg body no longer resets a
//   healthy session via the 'msg' default.
// - HB-549 add. 10: a group stanza arriving under the CANONICAL
//   sender form still recovers when the old sender-key chain lives
//   under the sender's alternate form in the identity map.
// - HB-609 add. 11: the signal provider refuses a body whose kind is
//   known but whose bytes fail the engine's own version/protobuf
//   decode as 'signal/invalid-ciphertext' (pre-decrypt validation),
//   so garbage stanzas never strike the session at the service.
//
// Harness follows the fix307-a stub style: TypedBus, a stub signal
// engine over a FakePort, deterministic + offline. The HB-609
// addendum 11 tests additionally use the real EngineSignalProvider,
// because the fix lives inside it.
import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const A_PEER = '628111'
const B_JID = '628222@s.whatsapp.net'
const B_PEER = '628222'
const B_LID = '777001@lid'
const GROUP = '120363000001@g.us'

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

// The eviction flood below moves a thousand stanzas through the
// receive machinery; it legitimately takes a while.
const FLOOD_ATTEMPTS = 40000

class StubSignal {
	constructor() {
		this.bundlePeerIds = []
		this.resetPeerIds = []
		this.decryptPeer = undefined
		this.groupDecrypt = undefined
		this.decryptPeerCalls = 0
	}

	resetPeer(peerId) {
		this.resetPeerIds.push(peerId)
	}

	async encryptForPeer(peerId, plaintext) {
		return { type: 'pkmsg', body: plaintext }
	}

	async decryptFromPeer(peerId, kind, body) {
		this.decryptPeerCalls += 1
		if (this.decryptPeer !== undefined) {
			return this.decryptPeer(peerId, kind, body)
		}

		return buildOutgoing({ text: 'masuk' }).protoBytes
	}

	async processPeerBundle(peerId) {
		this.bundlePeerIds.push(peerId)
	}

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

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 1 }
	}

	async processGroupDistribution() {}

	async encryptForGroup(groupId, plaintext) {
		return plaintext
	}

	async decryptFromGroup(groupId, senderId, body) {
		if (this.groupDecrypt !== undefined) {
			return this.groupDecrypt(groupId, senderId, body)
		}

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

const makeStubService = (options = {}) => {
	const signal = new StubSignal()
	const port = new FakePort(signal, SELF)
	const bus = new TypedBus()
	const events = { upserts: [], decryptFailures: [], escalations: [], commitFailed: [] }
	bus.on('messages.upsert', ({ message }) => events.upserts.push(message))
	bus.on('messages.decrypt-failure', (event) => events.decryptFailures.push(event))
	bus.on('messages.decrypt-failure-escalation', (event) => events.escalations.push(event))
	bus.on('messages.commit-failed', (event) => events.commitFailed.push(event))
	const service = new MessagesService(port, bus, { sleep: instantSleep, ...options })
	service.start()
	return { signal, port, bus, events, service }
}

// Inbound stanza whose enc body carries its own id as text, so the
// stub decrypt hook can key behaviour per message.
const incomingNode = (from, id, encType = 'pkmsg') => ({
	tag: 'message',
	attrs: { from, id, type: 'text' },
	content: [{ tag: 'enc', attrs: { v: '2', type: encType }, content: new TextEncoder().encode(id) }]
})

// Same stanza with NO type attribute on the enc node at all.
const incomingNodeNoType = (from, id) => ({
	tag: 'message',
	attrs: { from, id, type: 'text' },
	content: [{ tag: 'enc', attrs: { v: '2' }, content: new TextEncoder().encode(id) }]
})

// A store whose upsert always throws while armed (the HB-700 shape:
// the host's database is down), delegating reads to a real store.
class ThrowingStore {
	constructor() {
		this.inner = new MemoryMessageStore()
		this.armed = true
	}

	upsert(chatId, message) {
		if (this.armed) {
			throw new Error('host store write failed (scripted)')
		}

		this.inner.upsert(chatId, message)
	}

	get(chatId, id) {
		return this.inner.get(chatId, id)
	}
}

// ---- HB-609 add. 10: commitFailedIds survives eviction ------------------------

test('HB-609 add. 10: a commit-failed id stays recognised after 1000 newer commit failures evict it', async () => {
	const store = new ThrowingStore()
	const { signal, port, events, service } = makeStubService({ store })
	// First delivery of an id decrypts; its redelivery fails — the
	// ratchet material was consumed by the first attempt.
	const seen = new Set()
	signal.decryptPeer = (peerId, kind, body) => {
		const id = new TextDecoder().decode(body)
		if (seen.has(id)) {
			throw new SignalError('decrypt-failed', 'the ratchet state was consumed by the first delivery')
		}

		seen.add(id)
		return buildOutgoing({ text: 'terdekripsi' }).protoBytes
	}

	port.inject(incomingNode(B_JID, 'C-0'))
	await waitFor(() => events.commitFailed.length === 1, 'the first commit failure recorded')

	// Flood: 1005 more commit failures — enough to evict C-0 from
	// the primary tier (cap 1000). Bursts of 400 stay under the
	// receive-queue depth.
	let recorded = 1
	for (let start = 0; start < 1005; start += 400) {
		const burst = Math.min(400, 1005 - start)
		for (let i = 0; i < burst; i++) {
			port.inject(incomingNode(B_JID, `CF-${start + i}`))
		}

		recorded += burst
		await waitFor(() => events.commitFailed.length === recorded, `the commit-failure flood drained to ${recorded}`, FLOOD_ATTEMPTS)
	}

	// Three redeliveries of the evicted id: recognised as the known
	// commit failure, never counted towards escalation.
	for (let i = 0; i < 3; i++) {
		port.inject(incomingNode(B_JID, 'C-0'))
	}

	await waitFor(() => events.decryptFailures.filter((event) => event.id === 'C-0').length === 3, 'the redeliveries were answered', FLOOD_ATTEMPTS)
	assert.equal(events.escalations.length, 0, 'redeliveries of a commit-failed id never escalate — the record survived eviction in the second tier')
	assert.deepEqual(signal.resetPeerIds, [], 'no session reset was triggered')
	// Batch 3.0.25 amendment (HB-609 add. 96): recognition now
	// also draws the recovery receipt on decrypt-failed
	// redeliveries; the no-escalation guarantee above is the
	// recognition proof that survives eviction.
	assert.equal(port.retryReceipts().length, 3, 'each recognised redelivery drew its recovery receipt')
	service.dispose()
})

test('HB-609 add. 10: a commit-failed id is recognised on redelivery without any flood (control)', async () => {
	const store = new ThrowingStore()
	const { signal, port, events, service } = makeStubService({ store })
	const seen = new Set()
	signal.decryptPeer = (peerId, kind, body) => {
		const id = new TextDecoder().decode(body)
		if (seen.has(id)) {
			throw new SignalError('decrypt-failed', 'the ratchet state was consumed by the first delivery')
		}

		seen.add(id)
		return buildOutgoing({ text: 'terdekripsi' }).protoBytes
	}

	port.inject(incomingNode(B_JID, 'C-KEEP'))
	await waitFor(() => events.commitFailed.length === 1, 'the commit failure recorded')
	for (let i = 0; i < 3; i++) {
		port.inject(incomingNode(B_JID, 'C-KEEP'))
	}

	await waitFor(() => events.decryptFailures.filter((event) => event.id === 'C-KEEP').length === 3, 'the redeliveries were answered')
	assert.equal(events.escalations.length, 0)
	assert.deepEqual(signal.resetPeerIds, [])
	// Batch 3.0.25 amendment (HB-609 add. 96): recovery receipts.
	assert.equal(port.retryReceipts().length, 3)
	service.dispose()
})

// ---- HB-609 add. 12: an enc stanza with no type attribute ---------------------

test('HB-609 add. 12: a 1:1 enc stanza with no type attribute is a validation failure, never a session strike', async () => {
	const { signal, port, events, service } = makeStubService()
	// The stub mirrors the real engine: a pre-key body read as a
	// ratchet ('msg') body fails decryption; read as 'pkmsg' it
	// decrypts fine.
	signal.decryptPeer = (peerId, kind, body) => {
		if (kind !== 'pkmsg') {
			throw new SignalError('decrypt-failed', 'a ratchet session cannot read a pre-key body')
		}

		return buildOutgoing({ text: 'pk terbaca' }).protoBytes
	}

	for (const id of ['NT-1', 'NT-2', 'NT-3']) {
		port.inject(incomingNodeNoType(B_JID, id))
	}

	await waitFor(() => events.decryptFailures.length === 3, 'the three typeless stanzas were answered')
	assert.ok(
		events.decryptFailures.every((event) => event.code === 'signal/unsupported-kind'),
		'an absent kind is reported as the pre-decrypt validation code, not a decrypt failure'
	)
	assert.equal(signal.decryptPeerCalls, 0, 'decryption is never attempted for a stanza with no kind')
	assert.equal(events.escalations.length, 0, 'three typeless stanzas never escalate')
	assert.deepEqual(signal.resetPeerIds, [], 'the healthy session is never reset')
	assert.equal(events.upserts.length, 0, 'nothing is committed')

	// Control: the same body WITH type="pkmsg" commits.
	port.inject(incomingNode(B_JID, 'NT-OK', 'pkmsg'))
	await waitFor(() => events.upserts.length === 1, 'the typed control committed')
	assert.equal(events.upserts[0].content.text, 'pk terbaca')
	service.dispose()
})

// ---- HB-549 add. 10: canonical-arrival group fallback -------------------------

test('HB-549 add. 10: a group stanza arriving under the canonical form recovers via the alternate-form sender-key state', async () => {
	const { signal, port, events, service } = makeStubService()
	// The link is already known (learned from earlier traffic): the
	// old sender-key chain lives under the LID form, the canonical
	// (PN) form holds the rotated chain that cannot read the
	// delayed message.
	port.identity.link(B_JID, B_LID)
	signal.groupDecrypt = (groupId, senderId) => {
		if (senderId === B_PEER) {
			throw new SignalError('decrypt-failed', 'the rotated chain cannot read the delayed message')
		}

		return buildOutgoing({ text: 'v1 tertunda' }).protoBytes
	}

	port.inject({
		tag: 'message',
		attrs: { from: GROUP, participant: B_JID, participant_alt: B_LID, id: 'G-DELAYED', type: 'text' },
		content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: new Uint8Array([5, 5, 5]) }]
	})
	await waitFor(() => events.upserts.length === 1, 'the delayed message committed via the alternate form')
	assert.equal(events.upserts[0].content.text, 'v1 tertunda')
	assert.equal(events.decryptFailures.length, 0, 'no failure strike was recorded for a message that decrypted')
	assert.deepEqual(signal.resetPeerIds, [], 'no session reset was triggered')
	service.dispose()
})

test('HB-549 add. 10: a group stanza arriving under the raw form still recovers (addendum 9 control)', async () => {
	const { signal, port, events, service } = makeStubService()
	port.identity.link(B_JID, B_LID)
	signal.groupDecrypt = (groupId, senderId) => {
		if (senderId === B_PEER) {
			throw new SignalError('decrypt-failed', 'sender-key state lives under the raw form')
		}

		return buildOutgoing({ text: 'dari bentuk mentah' }).protoBytes
	}

	port.inject({
		tag: 'message',
		attrs: { from: GROUP, participant: B_LID, participant_alt: B_JID, id: 'G-RAW', type: 'text' },
		content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: new Uint8Array([5, 5, 5]) }]
	})
	await waitFor(() => events.upserts.length === 1, 'the message committed via the raw-form fallback')
	assert.equal(events.upserts[0].content.text, 'dari bentuk mentah')
	assert.equal(events.decryptFailures.length, 0)
	service.dispose()
})

// ---- HB-609 add. 11: provider-level body validation ---------------------------

const signedIdByProvider = new WeakMap()
const bundleFor = async (provider, preKeyStart = 500) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signedId = (signedIdByProvider.get(provider) ?? 0) + 1
	signedIdByProvider.set(provider, signedId)
	const signed = await provider.generateSignedPreKey(signedId)
	const preKeys = await provider.generatePreKeys(preKeyStart, 1)
	const first = preKeys[0]
	assert.ok(first)
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: first.keyId, publicKey: first.keyPair.publicKey }
	}
}

const pairedPeers = async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const b = new EngineSignalProvider(new InMemorySignalStore())
	await a.processPeerBundle(B_PEER, await bundleFor(b))
	await b.processPeerBundle(A_PEER, await bundleFor(a, 600))
	return { a, b }
}

const isInvalidCiphertext = (err) => err instanceof SignalError && err.code === 'signal/invalid-ciphertext'

test('HB-609 add. 11: the provider refuses undecodable bodies as signal/invalid-ciphertext, before any session work', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	// A version byte the engine itself rejects (current 15, minimum 15).
	await assert.rejects(provider.decryptFromPeer(B_PEER, 'pkmsg', new Uint8Array([0xff, 0x0a, 0x02, 0xaa])), isInvalidCiphertext)
	// A valid version byte over a body that is not decodable
	// protobuf (0xff is wire type 7, which no protobuf reader accepts).
	await assert.rejects(provider.decryptFromPeer(B_PEER, 'pkmsg', new Uint8Array([0x33, 0xff, 0xff, 0xff])), isInvalidCiphertext)
	// A ratchet-kind body whose inner span is a truncated
	// length-delimited field (declares 127 bytes, carries 1).
	await assert.rejects(
		provider.decryptFromPeer(B_PEER, 'msg', new Uint8Array([0x33, 0x0a, 0x7f, 0x01, 0, 0, 0, 0, 0, 0, 0, 0])),
		isInvalidCiphertext
	)

	// Control: genuine bodies from a paired peer still decrypt —
	// the pre-validation rejects only what the engine itself could
	// never decode.
	const { a, b } = await pairedPeers()
	const first = await b.encryptForPeer(A_PEER, buildOutgoing({ text: 'asli satu' }).protoBytes)
	assert.equal(first.kind, 'pkmsg')
	const plain1 = await a.decryptFromPeer(B_PEER, first.kind, first.body)
	assert.equal(new TextDecoder().decode(plain1), new TextDecoder().decode(buildOutgoing({ text: 'asli satu' }).protoBytes))
	// A reply round trip fills b's session, so its next encrypt is a
	// ratchet ('msg') body — which must pass the mirror too.
	const reply = await a.encryptForPeer(B_PEER, buildOutgoing({ text: 'balasan' }).protoBytes)
	await b.decryptFromPeer(A_PEER, reply.kind, reply.body)
	const second = await b.encryptForPeer(A_PEER, buildOutgoing({ text: 'asli dua' }).protoBytes)
	assert.equal(second.kind, 'msg')
	const plain2 = await a.decryptFromPeer(B_PEER, second.kind, second.body)
	assert.equal(new TextDecoder().decode(plain2), new TextDecoder().decode(buildOutgoing({ text: 'asli dua' }).protoBytes))
})

test('HB-609 add. 11: three garbage pkmsg stanzas never escalate and the healthy session survives', async () => {
	const { a, b } = await pairedPeers()
	const port = new FakePort(a, SELF)
	const bus = new TypedBus()
	const events = { upserts: [], decryptFailures: [], escalations: [] }
	bus.on('messages.upsert', ({ message }) => events.upserts.push(message))
	bus.on('messages.decrypt-failure', (event) => events.decryptFailures.push(event))
	bus.on('messages.decrypt-failure-escalation', (event) => events.escalations.push(event))
	const service = new MessagesService(port, bus, { sleep: instantSleep })
	service.start()

	const garbage = new Uint8Array([0xff, 0x0a, 0x02, 0xaa, 0xbb])
	for (const id of ['GARBAGE-1', 'GARBAGE-2', 'GARBAGE-3']) {
		port.inject({
			tag: 'message',
			attrs: { from: B_JID, id, type: 'text' },
			content: [{ tag: 'enc', attrs: { v: '2', type: 'pkmsg' }, content: garbage }]
		})
	}

	await waitFor(() => events.decryptFailures.length === 3, 'the garbage stanzas were answered')
	assert.ok(events.decryptFailures.every((event) => event.code === 'signal/invalid-ciphertext'), 'garbage is a validation failure, not a session failure')
	assert.equal(events.escalations.length, 0, 'three garbage stanzas never escalate')

	// The healthy session still works afterwards.
	const healthy = await b.encryptForPeer(A_PEER, buildOutgoing({ text: 'sehat' }).protoBytes)
	port.inject({
		tag: 'message',
		attrs: { from: B_JID, id: 'HEALTHY-1', type: 'text' },
		content: [{ tag: 'enc', attrs: { v: '2', type: healthy.kind }, content: healthy.body }]
	})
	await waitFor(() => events.upserts.length === 1, 'the healthy message committed after the garbage')
	assert.equal(events.upserts[0].content.text, 'sehat')
	service.dispose()
})
