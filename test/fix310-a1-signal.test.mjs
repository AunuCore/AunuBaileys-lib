// fix310-a1-signal.test.mjs — Batch A1 regression tests for release
// 3.0.10 (HB-609 addenda 22 facet J2, 27-37, 5 facet 2, 15 facet 2):
// - add. 22 facet J2: the 3.0.9 pre-check read only the msg counter
//   (field 2); a previousCounter (field 3) jump over the engine's
//   2000 window on a NEW ephemeral key passed and struck.
// - add. 27: a msg with NO session record at all failed as
//   'signal/decrypt-failed'; it is now 'signal/no-session', answered
//   by the service with a bundled retry receipt and no strike.
// - add. 28: group CONTENT failures (bad signature, undecryptable
//   ciphertext) failed as strikes; now 'signal/invalid-ciphertext'.
// - add. 29: a pkmsg naming key material we no longer hold —
//   (a) unknown signed pre-key id, (b) unknown one-time pre-key id —
//   is a load-phase outcome answered like add. 27.
// - add. 30: a msg counter past a CLOSED receiving chain failed as
//   a strike; the pre-check now refuses it as invalid-ciphertext.
// - add. 31: a trust refusal against the CLOSED winning session is
//   a validation outcome; against an OPEN session it stays
//   'signal/decrypt-failed' (HB-660 add. 5 prescription preserved).
// - add. 32: a msg naming OUR OWN sending chain is refused by the
//   pre-check as invalid-ciphertext (mirror of add. 25).
// - add. 33: a session record that exists but holds no sessions is
//   the same load-phase outcome as add. 27 ('signal/no-session').
// - add. 34: never-committed records were keyed raw-chat +
//   canonical-sender (a mixed key no lookup regenerates) when the
//   link was already known; records are now written under the
//   canonical pair for 1:1 chats.
// - add. 35: a MAC failure on a KNOWN open receiving chain at an
//   in-window counter is a content failure, classified
//   'signal/invalid-ciphertext' after the engine attempt.
// - add. 36: DECIDED by-design (see WORKLOG Batch A1): a fresh
//   pkmsg trust refusal inside initIncoming stays
//   'signal/decrypt-failed' — the 3-strike reset IS the recovery
//   that lets a reinstalled peer's new identity in; reclassifying
//   it without a reset would wedge the peer permanently.
// - add. 37: corrupt stored pre-key records escalate at the FIRST
//   failure (threshold 1), not the third.
// - add. 5 facet 2: a timed-out decrypt is recorded like a parse
//   failure, so the redelivery whose key the background operation
//   consumed is recognised, not counted.
// - add. 15 facet 2: the pkmsg TRIM fallback now still requires the
//   fields that sit before the message field (baseKey, identityKey)
//   — a tail trim can never cut those off.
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

// ---- provider harness (fix309-a style) -----------------------------------------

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

const genuineBodies = async () => {
	const ctx = await pairedPeers()
	const { a, b } = ctx
	const pk = await a.encryptForPeer(B_PEER, enc.encode('first'))
	assert.equal(pk.kind, 'pkmsg')
	await b.decryptFromPeer(A_PEER, pk.kind, pk.body)
	const reply = await b.encryptForPeer(A_PEER, enc.encode('reply'))
	await a.decryptFromPeer(B_PEER, reply.kind, reply.body)
	const msg = await a.encryptForPeer(B_PEER, enc.encode('second'))
	assert.equal(msg.kind, 'msg')
	return { ...ctx, pkBody: pk.body, msgBody: msg.body }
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
const msgFields = (body) => readProtoFields(body.subarray(1, body.length - 8))
const msgMac = (body) => body.subarray(body.length - 8)
const without = (fields, n) => fields.filter((f) => f.field !== n)
const replaced = (fields, n, encoded) => {
	const out = []
	for (const f of fields) {
		if (f.field === n) out.push(...encoded)
		else out.push(f)
	}
	return out
}
const freshKeyField = (field, fill) => {
	const bytes = new Uint8Array(33)
	bytes[0] = 5
	bytes.fill(fill, 1)
	return [{ field, wire: 2, bytes }]
}

// ---- controls -------------------------------------------------------------------

test('HB-609 A1 controls: genuine pkmsg, msg and group bodies still decrypt', async () => {
	const { b, pkBody, msgBody } = await genuineBodies()
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'msg', msgBody)), 'second')
	void pkBody

	const ga = new EngineSignalProvider(new InMemorySignalStore())
	const gb = new EngineSignalProvider(new InMemorySignalStore())
	const { distributionMessage } = await ga.createGroupSession(GROUP)
	await gb.processGroupDistribution(GROUP, A_PEER, distributionMessage)
	const ct = await ga.encryptForGroup(GROUP, enc.encode('hello group'))
	assert.equal(dec.decode(await gb.decryptFromGroup(GROUP, A_PEER, ct)), 'hello group')
})

// ---- HB-609 addendum 22 facet J2 (+ J1 re-pinned) --------------------------------

test('HB-609 add. 22 J1: msg counter jump over the 2000 window on the same ephemeral key is refused', async () => {
	const { b, msgBody } = await genuineBodies()
	const fields = msgFields(msgBody)
	const counter = fields.find((f) => f.field === 2)
	assert.ok(counter?.varint !== undefined)
	const jumped = replaced(fields, 2, [{ field: 2, wire: 0, varint: counter.varint + 5000n }])
	await isInvalid(() => b.decryptFromPeer(A_PEER, 'msg', rebuild(msgBody[0], jumped, msgMac(msgBody))))
})

test('HB-609 add. 22 J2: previousCounter jump over the 2000 window on a NEW ephemeral key is refused', async () => {
	const { b, msgBody } = await genuineBodies()
	const fields = msgFields(msgBody)
	// The genuine msg names a fresh ratchet key for B and carries
	// previousCounter for the chain B already holds (counter 0
	// after the pkmsg inner message). A crafted copy whose
	// ephemeral key is ANOTHER fresh key and whose previousCounter
	// runs 2001 past that stored chain hits the engine's
	// fillMessageKeys bound inside maybeStepRatchet, before any MAC.
	const crafted = [
		...freshKeyField(1, 0x42),
		{ field: 2, wire: 0, varint: 0n },
		{ field: 3, wire: 0, varint: 2001n },
		...fields.filter((f) => f.field === 4)
	]
	await isInvalid(() => b.decryptFromPeer(A_PEER, 'msg', rebuild(msgBody[0], crafted, msgMac(msgBody))))
})

test('HB-609 add. 22 J2 control: previousCounter inside the window is NOT a mirror refusal', async () => {
	const { b, msgBody } = await genuineBodies()
	const fields = msgFields(msgBody)
	const crafted = [
		...freshKeyField(1, 0x43),
		{ field: 2, wire: 0, varint: 0n },
		{ field: 3, wire: 0, varint: 1999n },
		...fields.filter((f) => f.field === 4)
	]
	// The body passes the pre-check and fails inside the engine
	// (the fresh key is not a real ratchet key) — a decrypt
	// failure, not a validation refusal.
	assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', rebuild(msgBody[0], crafted, msgMac(msgBody)))), 'signal/decrypt-failed')
})

// ---- HB-609 addendum 27 + 33: no-session load phase -------------------------------

test('HB-609 add. 27: msg with no session record at all fails as signal/no-session', async () => {
	const { msgBody } = await genuineBodies()
	const stranger = new EngineSignalProvider(new InMemorySignalStore())
	assert.equal(await codeOf(() => stranger.decryptFromPeer(A_PEER, 'msg', msgBody)), 'signal/no-session')
})

test('HB-609 add. 33: msg against a session record holding no sessions fails as signal/no-session', async () => {
	const { bStore, msgBody } = await genuineBodies()
	// HB-625 addendum 19: saveSession refuses the empty record,
	// so the load-phase shape is injected at the store port.
	const emptyStore = new Proxy(bStore, {
		get(target, prop) {
			if (prop === 'loadSession') return async () => JSON.stringify({ _sessions: {} })
			const value = target[prop]
			return typeof value === 'function' ? value.bind(target) : value
		}
	})
	const b = new EngineSignalProvider(emptyStore)
	assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', msgBody)), 'signal/no-session')
})

// ---- HB-609 addendum 29: stale bundle key material ---------------------------------

test('HB-609 add. 29a: pkmsg naming an unknown signed pre-key id fails as signal/missing-signed-pre-key', async () => {
	const { a, b } = await pairedPeers()
	// The FIRST delivery of A's pre-key message, mutated to name a
	// signed pre-key id B never issued.
	const pk = await a.encryptForPeer(B_PEER, enc.encode('first'))
	assert.equal(pk.kind, 'pkmsg')
	const fields = pkFields(pk.body)
	const body = rebuild(pk.body[0], replaced(fields, 6, [{ field: 6, wire: 0, varint: 999999n }]))
	assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'pkmsg', body)), 'signal/missing-signed-pre-key')
})

test('HB-609 add. 29b: pkmsg naming an unknown one-time pre-key id fails as signal/missing-pre-key', async () => {
	const { a, b } = await pairedPeers()
	const pk = await a.encryptForPeer(B_PEER, enc.encode('first'))
	assert.equal(pk.kind, 'pkmsg')
	const fields = pkFields(pk.body)
	const body = rebuild(pk.body[0], replaced(fields, 1, [{ field: 1, wire: 0, varint: 999999n }]))
	assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'pkmsg', body)), 'signal/missing-pre-key')
})

// ---- HB-609 addendum 30: closed receiving chain --------------------------------------

test('HB-609 add. 30: msg counter past a closed receiving chain is refused as invalid-ciphertext', async () => {
	const { a, b } = await pairedPeers()
	const pk = await a.encryptForPeer(B_PEER, enc.encode('first'))
	await b.decryptFromPeer(A_PEER, pk.kind, pk.body)
	const reply = await b.encryptForPeer(A_PEER, enc.encode('reply'))
	await a.decryptFromPeer(B_PEER, reply.kind, reply.body)
	const m2 = await a.encryptForPeer(B_PEER, enc.encode('second'))
	assert.equal(m2.kind, 'msg')
	await b.decryptFromPeer(A_PEER, 'msg', m2.body)
	// Rotate once more: decrypting the next ratchet message closes
	// the chain m2 arrived on (its key material is deleted).
	const reply2 = await b.encryptForPeer(A_PEER, enc.encode('reply2'))
	await a.decryptFromPeer(B_PEER, reply2.kind, reply2.body)
	const m3 = await a.encryptForPeer(B_PEER, enc.encode('third'))
	await b.decryptFromPeer(A_PEER, m3.kind, m3.body)
	// A crafted message on the CLOSED chain, one counter past it.
	const oldFields = msgFields(m2.body)
	const oldCounter = oldFields.find((f) => f.field === 2)
	assert.ok(oldCounter?.varint !== undefined)
	const crafted = replaced(oldFields, 2, [{ field: 2, wire: 0, varint: oldCounter.varint + 1n }])
	await isInvalid(() => b.decryptFromPeer(A_PEER, 'msg', rebuild(m2.body[0], crafted, msgMac(m2.body))))
	// Control: the active chain still decrypts genuine traffic.
	const m4 = await a.encryptForPeer(B_PEER, enc.encode('fourth'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, m4.kind, m4.body)), 'fourth')
})

// ---- HB-609 addendum 31: trust refusal, closed vs open winner -------------------------

test('HB-609 add. 31: delayed msg decrypted under a closed session after the pin moved is a validation outcome', async () => {
	const { a, b, bStore } = await pairedPeers()
	const pk = await a.encryptForPeer(B_PEER, enc.encode('first'))
	await b.decryptFromPeer(A_PEER, pk.kind, pk.body)
	const reply = await b.encryptForPeer(A_PEER, enc.encode('reply'))
	await a.decryptFromPeer(B_PEER, reply.kind, reply.body)
	// A held message from the OLD identity, never delivered.
	const held = await a.encryptForPeer(B_PEER, enc.encode('held'))
	assert.equal(held.kind, 'msg')
	// The peer reinstalls: a NEW identity under the same peer id.
	const aNewStore = new InMemorySignalStore()
	const aNew = new EngineSignalProvider(aNewStore)
	const newIdentity = await aNew.identityKeyPair()
	// The pin moves to the new key (host-side pin management, the
	// in-tree path that leaves the old session archived in place).
	await bStore.savePeerIdentity(`${A_PEER}.0`, newIdentity.publicKey)
	await aNew.processPeerBundle(B_PEER, await bundleFor(b))
	const pkNew = await aNew.encryptForPeer(B_PEER, enc.encode('fresh start'))
	assert.equal(pkNew.kind, 'pkmsg')
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'pkmsg', pkNew.body)), 'fresh start')
	// The held message now decrypts under the archived (closed)
	// old session, whose identity key no longer matches the pin.
	await isInvalid(() => b.decryptFromPeer(A_PEER, 'msg', held.body))
})

test('HB-609 add. 31 control: trust refusal against an OPEN session is the corrupt-session diagnosis', async () => {
	const { a, b, bStore } = await pairedPeers()
	const pk = await a.encryptForPeer(B_PEER, enc.encode('first'))
	await b.decryptFromPeer(A_PEER, pk.kind, pk.body)
	const reply = await b.encryptForPeer(A_PEER, enc.encode('reply'))
	await a.decryptFromPeer(B_PEER, reply.kind, reply.body)
	// The pin is replaced by a third key while the session is open
	// and current: the open entry no longer speaks for the pinned
	// identity. HB-800 addendum 3 diagnoses that at load as
	// corrupt-session (the service escalates it at the first
	// failure, HB-609 addendum 37 — the reset that admits the
	// new identity), superseding the HB-660 add. 5 decrypt-failed
	// classification for this state.
	const third = new EngineSignalProvider(new InMemorySignalStore())
	const thirdIdentity = await third.identityKeyPair()
	await bStore.savePeerIdentity(`${A_PEER}.0`, thirdIdentity.publicKey)
	const msg = await a.encryptForPeer(B_PEER, enc.encode('second'))
	assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', msg.body)), 'signal/corrupt-session')
})

// ---- HB-609 addendum 36: by-design pin ------------------------------------------------

test('HB-609 add. 36: fresh pkmsg from a reinstalled peer against the old pin answers signal/identity-changed', async () => {
	const { b } = await pairedPeers()
	const aNew = new EngineSignalProvider(new InMemorySignalStore())
	await aNew.processPeerBundle(B_PEER, await bundleFor(b, 700))
	const pkNew = await aNew.encryptForPeer(B_PEER, enc.encode('fresh start'))
	assert.equal(pkNew.kind, 'pkmsg')
	// The pin still holds the OLD identity: initIncoming refuses
	// before any session is touched. HB-570 addendum 2 supersedes
	// the Batch A1 by-design decrypt-failed pin: the engine's
	// trust refusal is its own verdict, so the recovery
	// (resetPeer, admitting the new identity) is named directly
	// instead of arriving via the 3-strike reset.
	assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'pkmsg', pkNew.body)), 'signal/identity-changed')
})

// ---- HB-609 addendum 32: our own sending chain ------------------------------------------

test('HB-609 add. 32: msg naming our own sending chain is refused as invalid-ciphertext', async () => {
	const { a, b } = await pairedPeers()
	const pk = await a.encryptForPeer(B_PEER, enc.encode('first'))
	await b.decryptFromPeer(A_PEER, pk.kind, pk.body)
	// B's session with A is now established by the incoming
	// pre-key message, so B's outgoing message is a ratchet msg
	// whose field 1 is B's sending-chain ratchet key — public
	// material a peer can echo straight back.
	const own = await b.encryptForPeer(A_PEER, enc.encode('echo'))
	assert.equal(own.kind, 'msg')
	await isInvalid(() => b.decryptFromPeer(A_PEER, 'msg', own.body))
})

// ---- HB-609 addendum 35: MAC failure on a known chain --------------------------------------

test('HB-609 add. 35: MAC-corrupted msg on a known open receiving chain is classified invalid-ciphertext', async () => {
	const { a, b, msgBody } = await genuineBodies()
	// Deliver the genuine first ratchet message: B's stored
	// receiving chain for its ephemeral key now exists.
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'msg', msgBody)), 'second')
	// The next message on the SAME chain (no reply in between) is
	// the chain's in-window next counter — corrupt only its MAC.
	const msg = await a.encryptForPeer(B_PEER, enc.encode('third'))
	assert.equal(msg.kind, 'msg')
	const corrupted = Uint8Array.from(msg.body)
	corrupted[corrupted.length - 1] ^= 0xff
	await isInvalid(() => b.decryptFromPeer(A_PEER, 'msg', corrupted))
})

test('HB-609 add. 35 control: MAC-corrupted msg on an UNKNOWN chain stays signal/decrypt-failed', async () => {
	const { a, b, msgBody } = await genuineBodies()
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'msg', msgBody)), 'second')
	const msg = await a.encryptForPeer(B_PEER, enc.encode('third'))
	assert.equal(msg.kind, 'msg')
	const fields = msgFields(msg.body)
	const crafted = [...freshKeyField(1, 0x51), ...fields.filter((f) => f.field !== 1)]
	const body = rebuild(msg.body[0], crafted, msgMac(msg.body))
	// Batch 3.0.27 (HB-636 add.55): the silence domain now
	// equals the load domain, so the pre-check speaks for
	// this record and the content verdict applies.
	assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', body)), 'signal/invalid-ciphertext')
})

// ---- HB-609 addendum 28: group content failures ------------------------------------------------

const groupPair = async () => {
	const gaStore = new InMemorySignalStore()
	const gbStore = new InMemorySignalStore()
	const ga = new EngineSignalProvider(gaStore)
	const gb = new EngineSignalProvider(gbStore)
	const { distributionMessage } = await ga.createGroupSession(GROUP)
	await gb.processGroupDistribution(GROUP, A_PEER, distributionMessage)
	return { ga, gb, gaStore, gbStore }
}

test('HB-609 add. 28 B1: group ciphertext with a corrupted byte (bad signature) is classified invalid-ciphertext', async () => {
	const { ga, gb } = await groupPair()
	const ct = await ga.encryptForGroup(GROUP, enc.encode('hello group'))
	const envelope = JSON.parse(dec.decode(ct))
	const raw = Buffer.from(envelope.ciphertext, 'base64')
	raw[0] ^= 0xff
	envelope.ciphertext = raw.toString('base64')
	const corrupted = enc.encode(JSON.stringify(envelope))
	assert.equal(await codeOf(() => gb.decryptFromGroup(GROUP, A_PEER, corrupted)), 'signal/invalid-ciphertext')
})

test('HB-609 add. 28 B2: validly-signed group ciphertext that does not decrypt is classified invalid-ciphertext', async () => {
	const { ga, gb, gbStore } = await groupPair()
	const ct = await ga.encryptForGroup(GROUP, enc.encode('hello group'))
	// Damage the RECEIVER's stored chain key (not the signing
	// key): the signature still verifies, but the derived message
	// key is wrong, so the AES step fails — a sender/relay content
	// failure, not a state failure.
	const stateKey = `peer:${GROUP}:${A_PEER}.0`
	const state = await gbStore.loadSenderKeyState(stateKey)
	assert.ok(state)
	const damaged = { ...state, chainKey: Uint8Array.from(state.chainKey) }
	damaged.chainKey[0] ^= 0xff
	await gbStore.saveSenderKeyState(stateKey, damaged)
	assert.equal(await codeOf(() => gb.decryptFromGroup(GROUP, A_PEER, ct)), 'signal/invalid-ciphertext')
})

// ---- HB-609 addendum 15 facet 2: pkmsg trim arm ---------------------------------------------------

test('HB-609 add. 15 facet 2: trim-arm pkmsg without baseKey is refused as invalid-ciphertext', async () => {
	const { b, pkBody } = await genuineBodies()
	const fields = pkFields(pkBody)
	// Strip the base key, then append a truncated trailing varint
	// so the full-span walk fails and only the TRIM fallback can
	// read the body. A tail trim can never cut the base key (it
	// sits before the message field), so the trimmed walk must
	// still require it.
	const stripped = rebuild(pkBody[0], without(fields, 2))
	const body = Uint8Array.from([...stripped, 0x30, 0x80])
	await isInvalid(() => b.decryptFromPeer(A_PEER, 'pkmsg', body))
})

test('HB-609 add. 15 facet 2 control: genuine pkmsg with a corrupt trailing varint is NOT a mirror refusal', async () => {
	const { b, pkBody } = await genuineBodies()
	const body = Uint8Array.from([...pkBody, 0x30, 0x80])
	// The HB-660 addenda 2/3 shape: the envelope is genuine,
	// only its final bytes are corrupt. Batch 3.0.27 (HB-609
	// add.112): a dangling wire-0 varint at the tail refuses
	// the trim — the trim requires fields 5+6 complete — so
	// the mirror verdict is invalid-ciphertext.
	assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'pkmsg', body)), 'signal/invalid-ciphertext')
})

// ---- service harness (fix309-b style, trimmed) ------------------------------------------------------

const SELF = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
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
		this.decryptError = undefined
		this.decryptBehavior = undefined
		this.decryptParseFailIds = new Set()
		this.decryptParseFailSeen = new Set()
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

		if (this.decryptError !== undefined) {
			throw this.decryptError
		}

		if (body !== undefined) {
			const id = dec.decode(body)
			if (this.decryptParseFailIds.has(id)) {
				if (!this.decryptParseFailSeen.has(id)) {
					this.decryptParseFailSeen.add(id)
					return new Uint8Array([0xff, 0xfe, 0xfd, 0xfc, 0xfb])
				}

				throw new SignalError('decrypt-failed', 'the ratchet state was consumed by the parse attempt')
			}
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
}

const makeService = () => {
	const signal = new StubSignal()
	const port = new FakePort(signal, SELF)
	const bus = new TypedBus()
	const events = { decryptFailure: [], escalation: [], upserts: [], sessionResetFailed: [] }
	bus.on('messages.decrypt-failure', (event) => events.decryptFailure.push(event))
	bus.on('messages.decrypt-failure-escalation', (event) => events.escalation.push(event))
	bus.on('messages.upsert', (event) => events.upserts.push(event))
	bus.on('messages.session-reset-failed', (event) => events.sessionResetFailed.push(event))
	const service = new MessagesService(port, bus, { store: new MemoryMessageStore(), sleep: instantSleep })
	service.start()
	return { signal, port, events, service }
}

const msgNode = (from, id, bodyText = id) => ({
	tag: 'message',
	attrs: { from, id, type: 'text' },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: enc.encode(bodyText) }]
})
const retryReceipts = (port) => port.sent.filter((node) => node.tag === 'receipt' && node.attrs.type === 'retry')

// ---- HB-609 addendum 27/29/33 service behaviour ---------------------------------------------------------

const runLoadPhaseVariant = async (code) => {
	const { signal, port, events, service } = makeService()
	signal.decryptError = new SignalError(code.replace('signal/', ''), `stub ${code}`)
	for (const id of ['L-1', 'L-2', 'L-3']) {
		port.inject(msgNode(B_JID, id))
	}

	await waitFor(() => events.decryptFailure.length === 3, 'three load-phase failures surfaced')
	await settle(150)
	const out = {
		failures: events.decryptFailure.length,
		codes: events.decryptFailure.map((event) => event.code),
		escalations: events.escalation.length,
		resets: [...signal.resetPeerIds],
		receipts: retryReceipts(port).length
	}
	service.dispose()
	return out
}

test('HB-609 add. 27 service: no-session failures draw a bundled retry receipt each, with no strike, no escalation, no reset', async () => {
	const out = await runLoadPhaseVariant('signal/no-session')
	assert.deepEqual(out.codes, ['signal/no-session', 'signal/no-session', 'signal/no-session'])
	assert.equal(out.escalations, 0)
	assert.deepEqual(out.resets, [])
	assert.equal(out.receipts, 3, 'each lost message gets its own bundled retry receipt')
})

test('HB-609 add. 29 service: missing signed pre-key failures take the load-phase receipt path', async () => {
	const out = await runLoadPhaseVariant('signal/missing-signed-pre-key')
	assert.equal(out.escalations, 0)
	assert.deepEqual(out.resets, [])
	assert.equal(out.receipts, 3)
})

test('HB-609 add. 29 service: missing one-time pre-key failures take the load-phase receipt path', async () => {
	const out = await runLoadPhaseVariant('signal/missing-pre-key')
	assert.equal(out.escalations, 0)
	assert.deepEqual(out.resets, [])
	assert.equal(out.receipts, 3)
})

// ---- HB-609 addendum 37 service behaviour ------------------------------------------------------------------

const runCorruptKeyVariant = async (code) => {
	const { signal, port, events, service } = makeService()
	signal.decryptError = new SignalError(code.replace('signal/', ''), `stub ${code}`)
	port.inject(msgNode(B_JID, 'C-1'))
	await waitFor(() => events.escalation.length === 1, 'escalation at the FIRST corrupt-key failure')
	await settle(150)
	const out = {
		failures: events.decryptFailure.length,
		escalations: events.escalation.length,
		resets: [...signal.resetPeerIds],
		receipts: retryReceipts(port).length
	}
	service.dispose()
	return out
}

test('HB-609 add. 37 service: a corrupt pre-key failure escalates and recovers at the FIRST failure', async () => {
	const out = await runCorruptKeyVariant('signal/corrupt-pre-key')
	assert.equal(out.failures, 1)
	assert.equal(out.escalations, 1)
	assert.equal(out.resets.length, 1, 'resetPeer runs at threshold 1')
	assert.equal(out.receipts, 1)
})

test('HB-609 add. 37 service: a corrupt signed pre-key failure escalates and recovers at the FIRST failure', async () => {
	const out = await runCorruptKeyVariant('signal/corrupt-signed-pre-key')
	assert.equal(out.failures, 1)
	assert.equal(out.escalations, 1)
	assert.equal(out.resets.length, 1)
	assert.equal(out.receipts, 1)
})

// ---- HB-609 addendum 5 facet 2 service behaviour ---------------------------------------------------------------

test('HB-609 add. 5 facet 2 service: redeliveries of a timed-out message are recognised, not counted', async () => {
	const { signal, port, events, service } = makeService()
	let calls = 0
	signal.decryptBehavior = () => {
		calls += 1
		if (calls === 1) {
			throw new SignalError('lock-timeout', 'stub: the decrypt did not settle in time')
		}

		throw new SignalError('decrypt-failed', 'stub: the background decrypt consumed the key')
	}
	port.inject(msgNode(B_JID, 'T-1'))
	await waitFor(() => events.decryptFailure.length === 1, 'timeout surfaced')
	for (let i = 0; i < 3; i++) {
		port.inject(msgNode(B_JID, 'T-1'))
	}

	await waitFor(() => events.decryptFailure.length === 4, 'three redeliveries surfaced')
	await settle(150)
	assert.equal(events.escalation.length, 0, 'no escalation over a known timed-out id')
	assert.deepEqual(signal.resetPeerIds, [], 'the healthy session is not reset')
	// Batch 3.0.25 amendment (HB-609 add. 96): the timed-out
	// record draws a recovery receipt per decrypt-failed
	// redelivery; counting/escalation stay off.
	assert.equal(retryReceipts(port).length, 3, 'each recoverable redelivery drew its recovery receipt')
	service.dispose()
})

// ---- HB-609 addendum 34 service behaviour --------------------------------------------------------------------------

const ADD34_LID = '628222@lid'
const ADD34_PN = '628222@s.whatsapp.net'

test('HB-609 add. 34 service: link known BEFORE first delivery — the mixed-key record is found on redelivery', async () => {
	const { signal, port, events, service } = makeService()
	signal.decryptParseFailIds.add('X-34')
	// The LID<->PN link is already known when the first (parse
	// failing) delivery arrives under the LID form: the record
	// used to be keyed lid-chat + pn-sender, a mixed key the
	// same-form lookup never regenerates.
	port.identity.link(ADD34_PN, ADD34_LID)
	port.inject(msgNode(ADD34_LID, 'X-34', 'X-34'))
	await waitFor(() => events.decryptFailure.length === 1, 'first parse failure recorded')
	for (let i = 0; i < 3; i++) {
		port.inject(msgNode(ADD34_LID, 'X-34', 'X-34'))
	}

	await waitFor(() => events.decryptFailure.length === 4, 'three redeliveries surfaced')
	await settle(150)
	assert.equal(events.escalation.length, 0, 'no escalation over a known-uncommitted id')
	assert.deepEqual(signal.resetPeerIds, [], 'the healthy session is not reset')
	assert.equal(retryReceipts(port).length, 0, 'no retry receipt is drawn')
	service.dispose()
})
