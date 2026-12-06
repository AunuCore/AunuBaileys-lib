// fix309-a-signal.test.mjs — Batch A regression tests for release
// 3.0.9 (HB-609 addenda 15-25, the pre-decrypt mirror family):
// - add. 15: required fields MISSING (msg f1/f4; pkmsg f2/f3/f6)
//   passed the mirror and failed in the engine as strikes.
// - add. 16: required fields present but EMPTY (zero-length bytes,
//   signedPreKeyId 0) passed the mirror.
// - add. 17: required byte fields with the WRONG WIRE TYPE
//   (varint/fixed64/fixed32 instead of length-delimited) passed.
// - add. 18: the pkmsg inner ratchet message was never decoded by
//   the mirror — inner garbage / bad inner version / missing inner
//   f1/f4 passed.
// - add. 19: curve public-key shape (33 bytes, 0x05 prefix) was
//   never validated for key fields (msg f1, pkmsg f2/f3, inner f1).
// - add. 20: group ciphertexts under an unlearned sender key
//   (keyId mismatch) or past the chain-jump cap failed as
//   'signal/decrypt-failed' strikes instead of the non-strike
//   'signal/no-sender-key' class.
// - add. 21: duplicated fields — the mirror was satisfied by the
//   FIRST occurrence while the engine reads the LAST.
// - add. 22: a 1:1 ratchet counter jump over the engine's
//   2000-message window passed the mirror and failed in the
//   engine as a strike; the engine rejection is now classified
//   as 'signal/invalid-ciphertext'.
// - add. 23: duplicated scalar id fields (pkmsg f1/f6) with a
//   bogus LAST occurrence passed; duplicates are refused outright.
// - add. 24: the msg counter field f2 was never validated —
//   missing / wrong wire type / duplicated all passed.
// - add. 25: a pkmsg carrying OUR OWN base key made the engine
//   throw 'Tried to lookup a session using our basekey' inside
//   initIncoming, wrapped as a strike; now classified as
//   'signal/invalid-ciphertext'.
//
// Harness follows the fix308-e style: the real EngineSignalProvider
// over in-memory stores, genuine ciphertexts mutated at the field
// level so every non-mutated part stays engine-genuine.
import assert from 'node:assert/strict'
import test from 'node:test'

import { SignalError } from '../dist/esm/kernel/errors.js'
import { readProtoFields } from '../dist/esm/kernel/session/proto.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const A_PEER = '628111'
const B_PEER = '628222'
const GROUP = '120207@g.us'
const enc = new TextEncoder()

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

// A genuine pkmsg from A to B plus a genuine msg on the same
// session (the pkmsg is delivered first so the ratchet exists).
const genuineBodies = async () => {
	const { a, b } = await pairedPeers()
	const pk = await a.encryptForPeer(B_PEER, enc.encode('first'))
	assert.equal(pk.kind, 'pkmsg')
	await b.decryptFromPeer(A_PEER, pk.kind, pk.body)
	const reply = await b.encryptForPeer(A_PEER, enc.encode('reply'))
	await a.decryptFromPeer(B_PEER, reply.kind, reply.body)
	const msg = await a.encryptForPeer(B_PEER, enc.encode('second'))
	assert.equal(msg.kind, 'msg')
	return { a, b, pkBody: pk.body, msgBody: msg.body }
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

// Minimal protobuf writers for crafting mirror inputs.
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
const fieldFixed64 = (field, bytes8) => [...varintBytes(field * 8 + 1), ...bytes8]
const fieldFixed32 = (field, bytes4) => [...varintBytes(field * 8 + 5), ...bytes4]
const encodeField = (f) => {
	if (f.wire === 0) return fieldVarint(f.field, f.varint)
	if (f.wire === 2) return fieldBytes(f.field, f.bytes)
	if (f.wire === 1) return fieldFixed64(f.field, f.bytes)
	return fieldFixed32(f.field, f.bytes)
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

// ---- controls -------------------------------------------------------------------

test('HB-609 add. 15-25 controls: genuine pkmsg, msg and group bodies still decrypt', async () => {
	const { b, pkBody, msgBody } = await genuineBodies()
	const { a } = await pairedPeers()
	void a
	assert.equal(new TextDecoder().decode(await b.decryptFromPeer(A_PEER, 'msg', msgBody)), 'second')
	void pkBody

	const ga = new EngineSignalProvider(new InMemorySignalStore())
	const gb = new EngineSignalProvider(new InMemorySignalStore())
	const { distributionMessage } = await ga.createGroupSession(GROUP)
	await gb.processGroupDistribution(GROUP, A_PEER, distributionMessage)
	const ct = await ga.encryptForGroup(GROUP, enc.encode('hello group'))
	assert.equal(new TextDecoder().decode(await gb.decryptFromGroup(GROUP, A_PEER, ct)), 'hello group')
})

// ---- HB-609 addendum 15: required fields missing --------------------------------

test('HB-609 add. 15: pkmsg without baseKey, identityKey or signedPreKeyId is refused as signal/invalid-ciphertext', async () => {
	const { b, pkBody } = await genuineBodies()
	const fields = pkFields(pkBody)
	for (const missing of [2, 3, 6]) {
		const body = rebuild(pkBody[0], without(fields, missing))
		await isInvalid(() => b.decryptFromPeer(A_PEER, 'pkmsg', body))
	}
})

test('HB-609 add. 15: msg without ephemeralKey or ciphertext is refused as signal/invalid-ciphertext', async () => {
	const { b, msgBody } = await genuineBodies()
	const fields = msgFields(msgBody)
	for (const missing of [1, 4]) {
		const body = rebuild(msgBody[0], without(fields, missing), msgMac(msgBody))
		await isInvalid(() => b.decryptFromPeer(A_PEER, 'msg', body))
	}
})

// ---- HB-609 addendum 16: required fields present but empty ----------------------

test('HB-609 add. 16: pkmsg with empty baseKey/message or signedPreKeyId 0 is refused as signal/invalid-ciphertext', async () => {
	const { b, pkBody } = await genuineBodies()
	const fields = pkFields(pkBody)
	const emptyBytes = (n) => [{ field: n, wire: 2, bytes: new Uint8Array(0) }]
	await isInvalid(() => b.decryptFromPeer(A_PEER, 'pkmsg', rebuild(pkBody[0], replaced(fields, 2, emptyBytes(2)))))
	await isInvalid(() => b.decryptFromPeer(A_PEER, 'pkmsg', rebuild(pkBody[0], replaced(fields, 4, emptyBytes(4)))))
	await isInvalid(() =>
		b.decryptFromPeer(A_PEER, 'pkmsg', rebuild(pkBody[0], replaced(fields, 6, [{ field: 6, wire: 0, varint: 0n }])))
	)
})

test('HB-609 add. 16: msg with empty ephemeralKey or ciphertext is refused as signal/invalid-ciphertext', async () => {
	const { b, msgBody } = await genuineBodies()
	const fields = msgFields(msgBody)
	const emptyBytes = (n) => [{ field: n, wire: 2, bytes: new Uint8Array(0) }]
	await isInvalid(() => b.decryptFromPeer(A_PEER, 'msg', rebuild(msgBody[0], replaced(fields, 1, emptyBytes(1)), msgMac(msgBody))))
	await isInvalid(() => b.decryptFromPeer(A_PEER, 'msg', rebuild(msgBody[0], replaced(fields, 4, emptyBytes(4)), msgMac(msgBody))))
})

// ---- HB-609 addendum 17: wrong wire types ----------------------------------------

test('HB-609 add. 17: required byte fields with a non-length-delimited wire type are refused as signal/invalid-ciphertext', async () => {
	const { b, pkBody, msgBody } = await genuineBodies()
	const pFields = pkFields(pkBody)
	// field 4 as a varint (wire 0)
	await isInvalid(() =>
		b.decryptFromPeer(A_PEER, 'pkmsg', rebuild(pkBody[0], replaced(pFields, 4, [{ field: 4, wire: 0, varint: 0n }])))
	)
	// field 2 as fixed64 (wire 1)
	await isInvalid(() =>
		b.decryptFromPeer(A_PEER, 'pkmsg', rebuild(pkBody[0], replaced(pFields, 2, [{ field: 2, wire: 1, bytes: new Uint8Array(8) }])))
	)
	const mFields = msgFields(msgBody)
	// msg field 4 as fixed32 (wire 5)
	await isInvalid(() =>
		b.decryptFromPeer(A_PEER, 'msg', rebuild(msgBody[0], replaced(mFields, 4, [{ field: 4, wire: 5, bytes: new Uint8Array(4) }]), msgMac(msgBody)))
	)
})

// ---- HB-609 addendum 18: inner ratchet message -----------------------------------

const withInner = (pkBody, innerBody) => {
	const fields = pkFields(pkBody)
	return rebuild(pkBody[0], replaced(fields, 4, [{ field: 4, wire: 2, bytes: innerBody }]))
}
const innerOf = (pkBody) => pkFields(pkBody).find((f) => f.field === 4)?.bytes

test('HB-609 add. 18: pkmsg whose inner message is garbage, badly versioned or missing inner fields is refused as signal/invalid-ciphertext', async () => {
	const { b, pkBody } = await genuineBodies()
	const inner = innerOf(pkBody)
	assert.ok(inner)
	// inner garbage: compatible version byte, undecodable span
	const garbage = Uint8Array.from([0x33, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01, 0, 0, 0, 0, 0, 0, 0, 0])
	await isInvalid(() => b.decryptFromPeer(A_PEER, 'pkmsg', withInner(pkBody, garbage)))
	// inner version byte incompatible
	const badVersion = Uint8Array.from(inner)
	badVersion[0] = 0x11
	await isInvalid(() => b.decryptFromPeer(A_PEER, 'pkmsg', withInner(pkBody, badVersion)))
	// inner missing f1 / f4
	const innerFields = readProtoFields(inner.subarray(1, inner.length - 8))
	const innerMac = inner.subarray(inner.length - 8)
	for (const missing of [1, 4]) {
		const rebuiltInner = rebuild(inner[0], without(innerFields, missing), innerMac)
		await isInvalid(() => b.decryptFromPeer(A_PEER, 'pkmsg', withInner(pkBody, rebuiltInner)))
	}
})

// ---- HB-609 addendum 19: curve key shape ------------------------------------------

test('HB-609 add. 19: key fields that are not 33-byte 0x05-prefixed public keys are refused as signal/invalid-ciphertext', async () => {
	const { b, pkBody, msgBody } = await genuineBodies()
	const mFields = msgFields(msgBody)
	const short = [{ field: 1, wire: 2, bytes: new Uint8Array(5) }]
	await isInvalid(() => b.decryptFromPeer(A_PEER, 'msg', rebuild(msgBody[0], replaced(mFields, 1, short), msgMac(msgBody))))
	const badPrefixBytes = new Uint8Array(33)
	const wrongPrefix = [{ field: 1, wire: 2, bytes: badPrefixBytes }]
	await isInvalid(() => b.decryptFromPeer(A_PEER, 'msg', rebuild(msgBody[0], replaced(mFields, 1, wrongPrefix), msgMac(msgBody))))
	const pFields = pkFields(pkBody)
	const wrongPrefix3 = [{ field: 3, wire: 2, bytes: new Uint8Array(33) }]
	await isInvalid(() => b.decryptFromPeer(A_PEER, 'pkmsg', rebuild(pkBody[0], replaced(pFields, 3, wrongPrefix3))))
})

// ---- HB-609 addendum 20: group non-strike classification ---------------------------

test('HB-609 add. 20: group ciphertext under an unlearned sender key fails as signal/no-sender-key, not a strike', async () => {
	const ga = new EngineSignalProvider(new InMemorySignalStore())
	const gb = new EngineSignalProvider(new InMemorySignalStore())
	const { distributionMessage } = await ga.createGroupSession(GROUP)
	await gb.processGroupDistribution(GROUP, A_PEER, distributionMessage)
	// Sender rotates to a fresh key whose distribution never arrives.
	const rotated = new EngineSignalProvider(new InMemorySignalStore())
	await rotated.createGroupSession(GROUP)
	const ct = await rotated.encryptForGroup(GROUP, enc.encode('under a new key'))
	assert.equal(await codeOf(() => gb.decryptFromGroup(GROUP, A_PEER, ct)), 'signal/no-sender-key')
})

test('HB-609 add. 20: group ciphertext past the chain-jump cap fails as signal/no-sender-key, not a strike', async () => {
	const ga = new EngineSignalProvider(new InMemorySignalStore())
	const gb = new EngineSignalProvider(new InMemorySignalStore())
	const { distributionMessage } = await ga.createGroupSession(GROUP)
	await gb.processGroupDistribution(GROUP, A_PEER, distributionMessage)
	let last
	for (let i = 0; i < 1002; i++) {
		last = await ga.encryptForGroup(GROUP, enc.encode(`jump ${i}`))
	}
	assert.ok(last)
	assert.equal(await codeOf(() => gb.decryptFromGroup(GROUP, A_PEER, last)), 'signal/no-sender-key')
})

// ---- HB-609 addendum 21: duplicates, engine reads last ------------------------------

test('HB-609 add. 21: pkmsg with a duplicated message or baseKey field is refused as signal/invalid-ciphertext', async () => {
	const { b, pkBody } = await genuineBodies()
	const fields = pkFields(pkBody)
	const genuine4 = fields.filter((f) => f.field === 4)
	const dupMessage = [...fields, ...genuine4]
	await isInvalid(() => b.decryptFromPeer(A_PEER, 'pkmsg', rebuild(pkBody[0], dupMessage)))
	const genuine2 = fields.filter((f) => f.field === 2)
	const dupBaseKey = [...fields, ...genuine2]
	await isInvalid(() => b.decryptFromPeer(A_PEER, 'pkmsg', rebuild(pkBody[0], dupBaseKey)))
})

// ---- HB-609 addendum 22: ratchet counter jump over the engine window -----------------

test('HB-609 add. 22: msg with a counter jump over the 2000-message engine window is refused as signal/invalid-ciphertext', async () => {
	const { b, msgBody } = await genuineBodies()
	const fields = msgFields(msgBody)
	const counter = fields.find((f) => f.field === 2)
	assert.ok(counter?.varint !== undefined)
	const jumped = replaced(fields, 2, [{ field: 2, wire: 0, varint: counter.varint + 5000n }])
	await isInvalid(() => b.decryptFromPeer(A_PEER, 'msg', rebuild(msgBody[0], jumped, msgMac(msgBody))))
})

// ---- HB-609 addendum 23: duplicated scalar ids ---------------------------------------

test('HB-609 add. 23: pkmsg with duplicated preKeyId or signedPreKeyId is refused as signal/invalid-ciphertext', async () => {
	const { b, pkBody } = await genuineBodies()
	const fields = pkFields(pkBody)
	const dupPreKeyId = [...fields, { field: 1, wire: 0, varint: 999999n }]
	await isInvalid(() => b.decryptFromPeer(A_PEER, 'pkmsg', rebuild(pkBody[0], dupPreKeyId)))
	const dupSignedId = [...fields, { field: 6, wire: 0, varint: 999999n }]
	await isInvalid(() => b.decryptFromPeer(A_PEER, 'pkmsg', rebuild(pkBody[0], dupSignedId)))
})

// ---- HB-609 addendum 24: msg counter field validation ----------------------------------

test('HB-609 add. 24: msg without a counter, with a wrongly-typed counter or with a duplicated counter is refused as signal/invalid-ciphertext', async () => {
	const { b, msgBody } = await genuineBodies()
	const fields = msgFields(msgBody)
	await isInvalid(() => b.decryptFromPeer(A_PEER, 'msg', rebuild(msgBody[0], without(fields, 2), msgMac(msgBody))))
	const wrongWire = replaced(fields, 2, [{ field: 2, wire: 2, bytes: new Uint8Array([7]) }])
	await isInvalid(() => b.decryptFromPeer(A_PEER, 'msg', rebuild(msgBody[0], wrongWire, msgMac(msgBody))))
	const dup = [...fields, { field: 2, wire: 0, varint: 5000n }]
	await isInvalid(() => b.decryptFromPeer(A_PEER, 'msg', rebuild(msgBody[0], dup, msgMac(msgBody))))
})

// ---- HB-609 addendum 25: our own base key echoed back --------------------------------------

test('HB-609 add. 25: pkmsg carrying our own base key is refused as signal/invalid-ciphertext', async () => {
	const { a, b } = await pairedPeers()
	// B's own outgoing pkmsg carries B's base key in field 2 — the
	// value is public (B sends it to A), so a peer can echo it back.
	const own = await b.encryptForPeer(A_PEER, enc.encode('echo'))
	assert.equal(own.kind, 'pkmsg')
	await isInvalid(() => b.decryptFromPeer(A_PEER, 'pkmsg', own.body))
	void a
})
