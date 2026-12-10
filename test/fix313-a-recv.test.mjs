// fix313-a-recv.test.mjs — Batch A regression tests for release
// 3.0.13 (receive pipeline: decrypt-failure classification + retry
// receipt):
// - HB-609 add. 39: an ARCHIVED session's frozen previous chain
//   vetoed a genuine message in the J2 pre-check; closed sessions
//   no longer take part in that check.
// - HB-609 add. 40: a MAC failure on a provably FRESH receiving
//   chain (first message after a ratchet step) was a strike
//   ('signal/decrypt-failed'); it is the add. 35 content failure.
// - HB-609 add. 41: a MAC failure inside a pkmsg envelope touches
//   no stored state at all (the session build is never persisted,
//   the pre-key is never removed); it is a content failure too.
// - HB-609 add. 42: a redelivery of a TIMED-OUT message arrives as
//   'signal/replayed-message' and drew no recovery signal; the
//   timed-out record now draws the bundled retry receipt.
// - HB-609 add. 43: a redelivery of a COMMIT-FAILED message also
//   arrives as 'signal/replayed-message' and the validation branch
//   returned before the commit-failed record was consulted; that
//   record now draws the bundled retry receipt, while a
//   parse-failed-only record still draws none.
// - HB-627 add. 4: a group redelivery whose sender-key iteration
//   was already consumed was a strike; the group arm now classifies
//   it 'signal/replayed-message', mirroring the 1:1 add. 3 arm.
// - HB-742 add. 1: the receive queue was bounded by stanza COUNT
//   only, so retention scaled with stanza size; a per-queue byte
//   budget now drops observably past the cap.
// - HB-980: every load-phase recovery receipt minted a fresh
//   one-time pre-key, churning the store and evicting published
//   keys at the cap; a one-key bundle re-offers the still-unused
//   key the previous bundle handed out.
import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { readProtoFields } from '../dist/esm/kernel/session/proto.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const A_PEER = '628111'
const B_PEER = '628222'
const GROUP = '120207@g.us'
const enc = new TextEncoder()
const dec = new TextDecoder()

// ---- provider harness (fix310-a1 style) -----------------------------------------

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
	const aStore = new InMemorySignalStore()
	const bStore = new InMemorySignalStore()
	const a = new EngineSignalProvider(aStore)
	const b = new EngineSignalProvider(bStore)
	await a.processPeerBundle(B_PEER, await bundleFor(b))
	await b.processPeerBundle(A_PEER, await bundleFor(a, 600))
	return { a, b, aStore, bStore }
}

const codeOf = async (fn) => {
	try {
		await fn()
		return 'NO-THROW'
	} catch (err) {
		return err instanceof SignalError ? err.code : `RAW:${String(err)}`
	}
}
const isInvalid = async (fn) => {
	assert.equal(await codeOf(fn), 'signal/invalid-ciphertext')
}

const varintBytes = (value) => {
	const out = []
	let rest = BigInt(value)
	do {
		let byte = Number(rest & 0x7fn)
		rest >>= 7n
		if (rest > 0n) byte |= 0x80
		out.push(byte)
	} while (rest > 0n)
	return out
}
const fieldVarint = (field, value) => [...varintBytes(field * 8), ...varintBytes(value)]
const fieldBytes = (field, bytes) => [...varintBytes(field * 8 + 2), ...varintBytes(bytes.length), ...bytes]
const encodeField = (f) => {
	if (f.wire === 0) return fieldVarint(f.field, f.varint)
	if (f.wire === 2) return fieldBytes(f.field, f.bytes)
	throw new Error(`unsupported wire ${f.wire}`)
}
const rebuild = (versionByte, fields, mac) =>
	Uint8Array.from([versionByte, ...fields.flatMap(encodeField), ...(mac ?? [])])
const pkFields = (body) => readProtoFields(body.subarray(1))
const replaced = (fields, n, encoded) => {
	const out = []
	for (const f of fields) {
		if (f.field === n) out.push(...encoded)
		else out.push(f)
	}
	return out
}

// ---- HB-609 addendum 39: archived session J2 veto ---------------------------------

test('HB-609 add. 39: a genuine message after a >2000 burst is not vetoed by an archived session in the J2 pre-check', async () => {
	const { a, b, bStore } = await pairedPeers()
	const pk = await a.encryptForPeer(B_PEER, enc.encode('first'))
	await b.decryptFromPeer(A_PEER, pk.kind, pk.body)

	// Inject an ARCHIVED clone of the session into B's record —
	// a snapshot of the P0 state (the probe's construction): a new
	// base key, an old closing timestamp, and chains frozen at
	// this moment, so its last-remote receiving chain sits at
	// counter 0 forever while the live session moves on.
	const raw = await bStore.loadSession(`${A_PEER}.1`)
	assert.ok(raw)
	const record = JSON.parse(raw)
	const openEntry = Object.values(record._sessions).find((s) => s.indexInfo.baseKeyType === 2)
	assert.ok(openEntry)
	const clone = JSON.parse(JSON.stringify(openEntry))
	const fakeBase = new Uint8Array(33)
	fakeBase[0] = 5
	fakeBase.fill(0x77, 1)
	const fakeBaseId = Buffer.from(fakeBase).toString('base64')
	clone.indexInfo.baseKey = fakeBaseId
	clone.indexInfo.closed = 1_111_111_111_111
	record._sessions[fakeBaseId] = clone
	await bStore.saveSession(`${A_PEER}.1`, JSON.stringify(record))

	const reply = await b.encryptForPeer(A_PEER, enc.encode('reply'))
	await a.decryptFromPeer(B_PEER, reply.kind, reply.body)
	const second = await a.encryptForPeer(B_PEER, enc.encode('second'))
	assert.equal(second.kind, 'msg')
	await b.decryptFromPeer(A_PEER, 'msg', second.body)

	// One-way burst: B decrypts every message on the same chain, so
	// the open session's chain counter runs past 2000 while the
	// archived clone's frozen chain stays at 0.
	for (let i = 0; i < 2005; i++) {
		const burst = await a.encryptForPeer(B_PEER, enc.encode(`burst ${i}`))
		await b.decryptFromPeer(A_PEER, 'msg', burst.body)
	}

	// B replies once; A's next message ratchets to a fresh chain
	// whose previousCounter continues the burst chain — in window
	// for the open session, >2000 ahead of the archived clone.
	const reply2 = await b.encryptForPeer(A_PEER, enc.encode('reply2'))
	await a.decryptFromPeer(B_PEER, reply2.kind, reply2.body)
	const genuine = await a.encryptForPeer(B_PEER, enc.encode('genuine after burst'))
	assert.equal(genuine.kind, 'msg')
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'msg', genuine.body)), 'genuine after burst')
})

// ---- HB-609 addendum 40: fresh-chain MAC -------------------------------------------

test('HB-609 add. 40: MAC-corrupted first message on a fresh chain is classified invalid-ciphertext, and the genuine one still decrypts', async () => {
	const { a, b } = await pairedPeers()
	const pk = await a.encryptForPeer(B_PEER, enc.encode('first'))
	await b.decryptFromPeer(A_PEER, pk.kind, pk.body)
	const reply = await b.encryptForPeer(A_PEER, enc.encode('reply'))
	await a.decryptFromPeer(B_PEER, reply.kind, reply.body)
	// First message after the ratchet step: a NEW ephemeral key,
	// counter 0, previousCounter continuing B's stored chain.
	const fresh = await a.encryptForPeer(B_PEER, enc.encode('fresh first'))
	assert.equal(fresh.kind, 'msg')
	const corrupted = Uint8Array.from(fresh.body)
	corrupted[corrupted.length - 1] ^= 0xff
	await isInvalid(() => b.decryptFromPeer(A_PEER, 'msg', corrupted))
	// Control: the genuine fresh message still decrypts — the
	// corrupt copy consumed nothing.
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'msg', fresh.body)), 'fresh first')
})

// ---- HB-609 addendum 41: pkmsg inner MAC --------------------------------------------

test('HB-609 add. 41: pkmsg with a corrupted inner MAC is classified invalid-ciphertext, and the genuine pkmsg still decrypts', async () => {
	const { a, b } = await pairedPeers()
	const pk = await a.encryptForPeer(B_PEER, enc.encode('first'))
	assert.equal(pk.kind, 'pkmsg')
	const fields = pkFields(pk.body)
	// Field 4 is the inner ratchet message (its last bytes are the
	// inner MAC); flipping one MAC byte fails the inner MAC check
	// and nothing else.
	const messageField = fields.find((f) => f.field === 4)
	assert.ok(messageField?.bytes)
	const inner = Uint8Array.from(messageField.bytes)
	inner[inner.length - 1] ^= 0xff
	const body = rebuild(pk.body[0], replaced(fields, 4, [{ field: 4, wire: 2, bytes: inner }]))
	await isInvalid(() => b.decryptFromPeer(A_PEER, 'pkmsg', body))
	// Control: the failure persisted nothing and consumed no
	// pre-key — the genuine envelope still opens.
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'pkmsg', pk.body)), 'first')
})

// ---- HB-627 addendum 4: group already-consumed iteration ------------------------------

test('HB-627 add. 4: a group redelivery whose iteration was already consumed is classified replayed-message', async () => {
	const ga = new EngineSignalProvider(new InMemorySignalStore())
	const gb = new EngineSignalProvider(new InMemorySignalStore())
	const { distributionMessage } = await ga.createGroupSession(GROUP)
	await gb.processGroupDistribution(GROUP, A_PEER, distributionMessage)
	const ct = await ga.encryptForGroup(GROUP, enc.encode('hello group'))
	assert.equal(dec.decode(await gb.decryptFromGroup(GROUP, A_PEER, ct)), 'hello group')
	// The same bytes again: the iteration is already consumed and
	// no skipped key remains for it — a replay outcome, not a
	// session failure.
	assert.equal(await codeOf(() => gb.decryptFromGroup(GROUP, A_PEER, ct)), 'signal/replayed-message')
})

// ---- HB-980: one-key bundle reuse -------------------------------------------------------

test('HB-980: a one-key bundle re-offers the still-unused key instead of minting, and mints again once it is consumed', async () => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	// The recovery-receipt shape: the only caller that may re-offer
	// is the flagged one (buildRecoveryReceiptContent).
	const first = await provider.ownPreKeyBundle({ oneTimeCount: 1, reuseUnconsumedOneTimeKey: true })
	const firstKey = first.preKeys[0]
	assert.ok(firstKey)
	const idsAfterFirst = await store.preKeyIds()
	const second = await provider.ownPreKeyBundle({ oneTimeCount: 1, reuseUnconsumedOneTimeKey: true })
	assert.equal(second.preKeys[0]?.keyId, firstKey.keyId, 'the second bundle re-offers the same key')
	assert.deepEqual(second.preKeys[0]?.keyPair.publicKey, firstKey.keyPair.publicKey)
	assert.deepEqual(await store.preKeyIds(), idsAfterFirst, 'no new key was minted or stored')
	// Once the handed-out key is consumed (removed), the next
	// bundle mints a fresh one again.
	await store.removePreKey(firstKey.keyId)
	const third = await provider.ownPreKeyBundle({ oneTimeCount: 1, reuseUnconsumedOneTimeKey: true })
	assert.ok(third.preKeys[0])
	assert.notEqual(third.preKeys[0].keyId, firstKey.keyId)
})

test('HB-980 control: unflagged one-key bundles always mint distinct keys (HB-528 addendum discipline)', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	const [a, b] = await Promise.all([provider.ownPreKeyBundle({ oneTimeCount: 1 }), provider.ownPreKeyBundle({ oneTimeCount: 1 })])
	assert.ok(a.preKeys[0])
	assert.ok(b.preKeys[0])
	assert.notEqual(a.preKeys[0].keyId, b.preKeys[0].keyId, 'two publication bundles must never share a one-time key id')
})

// ---- service harness (fix310-a1 style, trimmed) -----------------------------------------

const SELF = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const GROUP_JID = '120363001@g.us'
const instantSleep = () => Promise.resolve()
const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (predicate, label) => {
	for (let attempt = 0; attempt < 600; attempt++) {
		if (predicate()) return
		await new Promise((resolve) => setTimeout(resolve, 5))
	}
	throw new Error(`timed out waiting for ${label}`)
}
const pub33 = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}

class StubSignal {
	constructor() {
		this.resetPeerIds = []
		this.decryptBehavior = undefined
		this.groupDecryptBehavior = undefined
	}

	async resetPeer(peerId) {
		this.resetPeerIds.push(peerId)
	}

	async peerSessionInfo() {
		return undefined
	}

	async encryptForPeer(_peerId, plaintext) {
		return { kind: 'msg', body: plaintext }
	}

	async decryptFromPeer(_peerId, _kind, body) {
		if (this.decryptBehavior !== undefined) {
			return this.decryptBehavior(body)
		}

		return buildOutgoing({ text: 'balasan' }).protoBytes
	}

	async processPeerBundle() {}

	async ownPreKeyBundle() {
		return {
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub33(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: pub33(10), privateKey: new Uint8Array(32).fill(11) } }]
		}
	}

	async identityKeyPair() {
		return { publicKey: pub33(12), privateKey: new Uint8Array(32).fill(13) }
	}

	async registrationId() {
		return 4242
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 1 }
	}

	async processGroupDistribution() {}

	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}

	async decryptFromGroup(_groupId, _senderId, body) {
		if (this.groupDecryptBehavior !== undefined) {
			return this.groupDecryptBehavior(body)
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
}

const makeService = (store = new MemoryMessageStore()) => {
	const signal = new StubSignal()
	const port = new FakePort(signal, SELF)
	const bus = new TypedBus()
	const events = { decryptFailure: [], escalation: [], upserts: [], commitFailed: [], overflow: [] }
	bus.on('messages.decrypt-failure', (event) => events.decryptFailure.push(event))
	bus.on('messages.decrypt-failure-escalation', (event) => events.escalation.push(event))
	bus.on('messages.upsert', (event) => events.upserts.push(event))
	bus.on('messages.commit-failed', (event) => events.commitFailed.push(event))
	bus.on('messages.receive-queue-overflow', (event) => events.overflow.push(event))
	const service = new MessagesService(port, bus, { store, sleep: instantSleep })
	service.start()
	return { signal, port, events, service }
}

const msgNode = (from, id, bodyText = id, kind = 'msg') => ({
	tag: 'message',
	attrs: { from, id, type: 'text' },
	content: [{ tag: 'enc', attrs: { v: '2', type: kind }, content: enc.encode(bodyText) }]
})
const groupNode = (id) => ({
	tag: 'message',
	attrs: { from: GROUP_JID, id, type: 'text', participant: B_JID },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: enc.encode(id) }]
})
const retryReceipts = (port) => port.sent.filter((node) => node.tag === 'receipt' && node.attrs.type === 'retry')

// ---- HB-609 addendum 42: timed-out redelivery draws the recovery receipt -----------------

test('HB-609 add. 42: the replayed redelivery of a timed-out message draws a bundled retry receipt, with no strike and no reset', async () => {
	const { signal, port, events, service } = makeService()
	let calls = 0
	signal.decryptBehavior = () => {
		calls += 1
		if (calls === 1) {
			throw new SignalError('lock-timeout', 'stub: the decrypt did not settle in time')
		}

		throw new SignalError('replayed-message', 'stub: the background decrypt consumed the key')
	}
	port.inject(msgNode(B_JID, 'T-1'))
	await waitFor(() => events.decryptFailure.length === 1, 'timeout surfaced')
	port.inject(msgNode(B_JID, 'T-1'))
	await waitFor(() => events.decryptFailure.length === 2, 'redelivery surfaced')
	await settle(150)
	assert.equal(events.decryptFailure[1]?.code, 'signal/replayed-message')
	assert.equal(retryReceipts(port).length, 1, 'the timed-out redelivery draws the bundled retry receipt')
	assert.equal(events.escalation.length, 0)
	assert.deepEqual(signal.resetPeerIds, [])
	service.dispose()
})

// ---- HB-609 addendum 43: commit-failed redelivery draws the recovery receipt --------------

class CommitFlakyStore extends MemoryMessageStore {
	constructor() {
		super()
		this.failIds = new Set()
	}

	upsert(chatId, message) {
		if (this.failIds.has(message.id)) {
			throw new Error('stub store commit failure')
		}

		super.upsert(chatId, message)
	}
}

const runCommitFailVariant = async (kind) => {
	const store = new CommitFlakyStore()
	const id = kind === 'pkmsg' ? 'K-1' : 'M-1'
	store.failIds.add(id)
	const { signal, port, events, service } = makeService(store)
	let calls = 0
	signal.decryptBehavior = () => {
		calls += 1
		if (calls === 1) {
			return buildOutgoing({ text: 'isi' }).protoBytes
		}

		throw new SignalError('replayed-message', 'stub: the ratchet key was consumed by the first delivery')
	}
	port.inject(msgNode(B_JID, id, id, kind))
	await waitFor(() => events.commitFailed.length === 1, 'commit failure surfaced')
	port.inject(msgNode(B_JID, id, id, kind))
	await waitFor(() => events.decryptFailure.length === 1, 'redelivery surfaced')
	await settle(150)
	const out = {
		receipts: retryReceipts(port).length,
		escalations: events.escalation.length,
		resets: [...signal.resetPeerIds],
		upserts: events.upserts.length
	}
	service.dispose()
	return out
}

test('HB-609 add. 43: the replayed redelivery of a commit-failed msg draws a bundled retry receipt', async () => {
	const out = await runCommitFailVariant('msg')
	assert.equal(out.receipts, 1)
	assert.equal(out.escalations, 0)
	assert.deepEqual(out.resets, [])
	assert.equal(out.upserts, 0, 'the message was never committed')
})

test('HB-609 add. 43: the replayed redelivery of a commit-failed pkmsg draws a bundled retry receipt', async () => {
	const out = await runCommitFailVariant('pkmsg')
	assert.equal(out.receipts, 1)
	assert.equal(out.escalations, 0)
	assert.deepEqual(out.resets, [])
})

test('HB-609 add. 43 control: the replayed redelivery of a parse-failed-only message draws NO receipt', async () => {
	const { signal, port, events, service } = makeService()
	let calls = 0
	signal.decryptBehavior = () => {
		calls += 1
		if (calls === 1) {
			// Plaintext that decrypts but does not parse.
			return new Uint8Array([0xff, 0xfe, 0xfd, 0xfc, 0xfb])
		}

		throw new SignalError('replayed-message', 'stub: the ratchet key was consumed by the first delivery')
	}
	port.inject(msgNode(B_JID, 'P-1'))
	await waitFor(() => events.decryptFailure.length === 1, 'parse failure surfaced')
	port.inject(msgNode(B_JID, 'P-1'))
	await waitFor(() => events.decryptFailure.length === 2, 'redelivery surfaced')
	await settle(150)
	assert.equal(retryReceipts(port).length, 0, 'unparseable content cannot be recovered by re-encryption')
	assert.equal(events.escalation.length, 0)
	assert.deepEqual(signal.resetPeerIds, [])
	service.dispose()
})

// ---- HB-627 addendum 4: service facet -------------------------------------------------------

test('HB-627 add. 4 service: group replayed-message failures are not counted as strikes', async () => {
	const { signal, port, events, service } = makeService()
	signal.groupDecryptBehavior = () => {
		throw new SignalError('replayed-message', 'stub: group iteration already consumed')
	}
	for (const id of ['G-1', 'G-1', 'G-1']) {
		port.inject(groupNode(id))
	}

	await waitFor(() => events.decryptFailure.length === 3, 'three group redeliveries surfaced')
	await settle(150)
	assert.equal(events.escalation.length, 0, 'no escalation over a committed group message')
	assert.deepEqual(signal.resetPeerIds, [])
	assert.equal(retryReceipts(port).length, 0)
	service.dispose()
})

// ---- HB-742 addendum 1: receive-queue byte budget ----------------------------------------------

test('HB-742 add. 1: a receive queue parked with large stanzas drops observably on BYTES, not only on count', async () => {
	const { signal, port, events, service } = makeService()
	let releaseGate
	const gate = new Promise((resolve) => {
		releaseGate = resolve
	})
	let gated = true
	signal.decryptBehavior = async () => {
		if (gated) {
			await gate
		}

		return buildOutgoing({ text: 'balasan' }).protoBytes
	}
	// One small stanza parks in the gated decrypt; twenty 1 MiB
	// stanzas from the same sender queue behind it — far below the
	// 500-stanza depth cap, far above any sane byte retention.
	port.inject(msgNode(B_JID, 'Q-0'))
	const bigBody = new Uint8Array(1024 * 1024)
	for (let i = 1; i <= 20; i++) {
		port.inject({
			tag: 'message',
			attrs: { from: B_JID, id: `Q-${i}`, type: 'text' },
			content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: bigBody }]
		})
	}

	assert.ok(events.overflow.length >= 1, 'stanzas past the byte budget are dropped with the overflow event')
	assert.ok(events.overflow.every((event) => event.code === 'messages/receive-queue-full'))
	gated = false
	releaseGate()
	await settle(200)
	service.dispose()
})
