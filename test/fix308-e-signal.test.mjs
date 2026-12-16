// fix308-e-signal.test.mjs — Batch E regression tests for release
// 3.0.8 (signal pre-decrypt mirror):
// - HB-609 add. 13: the pkmsg branch's full-span walk must ALSO
//   require field 4 (the message field) — only the trim path
//   required it. A protobuf-valid pre-key envelope without field 4
//   (and the empty-span 1-byte body) passed the mirror and landed
//   on the engine as an escalation strike ('decrypt-failed' /
//   'missing-signed-pre-key') instead of 'invalid-ciphertext'.
// - HB-609 add. 14: the msg branch's gate
//   `versionCompatible && data.length > 9` let two classes through
//   unmirrored — incompatible-version bodies and bodies of 9 bytes
//   or fewer — and both landed as 'decrypt-failed'. Both are now
//   refused as 'signal/invalid-ciphertext', symmetric with pkmsg.
//   The engine's version rule is the tuple (current >= 3,
//   minimum <= 3): 0x43 (current 4, minimum 3) is COMPATIBLE and
//   must still reach the engine.
//
// Harness follows the fix308-a style: the real EngineSignalProvider
// over in-memory stores, because the fixes live inside it.
import assert from 'node:assert/strict'
import test from 'node:test'

import { SignalError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'

const A_PEER = '628111'
const B_PEER = '628222'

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
const isSignalError = (err) => err instanceof SignalError

// Minimal protobuf encoder for crafting mirror inputs.
const varintBytes = (value) => {
	const out = []
	let rest = value
	do {
		let byte = rest % 128
		rest = Math.floor(rest / 128)
		if (rest > 0) {
			byte |= 0x80
		}

		out.push(byte)
	} while (rest > 0)
	return out
}
const fieldVarint = (field, value) => [...varintBytes(field * 8), ...varintBytes(value)]
const fieldBytes = (field, bytes) => [...varintBytes(field * 8 + 2), ...varintBytes(bytes.length), ...bytes]

// ---- HB-609 addendum 13 ---------------------------------------------------------

test('HB-609 add. 13: a pkmsg envelope without the message field is refused as signal/invalid-ciphertext', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	// A protobuf-valid pre-key envelope carrying every recorded
	// field EXCEPT field 4 (message): ids as varints, identity and
	// base key as 33-byte fields — the full-span walk succeeds, so
	// only the field-4 criterion can refuse it.
	const noMessage = new Uint8Array([
		0x33,
		...fieldVarint(1, 600),
		...fieldBytes(2, new Uint8Array(33)),
		...fieldBytes(3, new Uint8Array(33)),
		...fieldVarint(5, 255),
		...fieldVarint(6, 1)
	])
	await assert.rejects(provider.decryptFromPeer(B_PEER, 'pkmsg', noMessage), isInvalidCiphertext)

	// The extreme case: a 1-byte body (version byte only) walks an
	// empty span, which is defined — it used to pass the mirror and
	// land on the engine as 'signal/missing-signed-pre-key'.
	await assert.rejects(provider.decryptFromPeer(B_PEER, 'pkmsg', new Uint8Array([0x33])), isInvalidCiphertext)
})

test('HB-609 add. 13 control: a pkmsg envelope WITH the message field still reaches the engine, and a genuine one decrypts', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	// Field 4 present with a well-formed inner message (real
	// public keys, valid inner shape): the mirror must let it
	// through — the failure, if any, is the engine's to classify,
	// never this pre-decrypt refusal. (The original synthetic
	// body used zero-filled key fields and a junk inner message;
	// HB-609 addenda 18/19 in release 3.0.9 widened the mirror to
	// refuse exactly those shapes, so the control now uses
	// well-formed fields and keeps the same assertion.)
	// Batch 3.0.26 amendment (item 71, HB-570 add. 6): the
	// envelope identity (field 3) must be a PEER identity —
	// a pkmsg carrying our own identity key is now refused
	// as invalid-ciphertext before any pin can stage, so
	// the control rig mints a distinct peer identity (and
	// a distinct base/ephemeral key) instead of reusing
	// the receiver's own pair on both sides.
	const peer = new EngineSignalProvider(new InMemorySignalStore())
	const peerIdentity = await peer.identityKeyPair()
	const peerBaseKey = (await peer.generateSignedPreKey(1)).keyPair.publicKey
	const inner = new Uint8Array([
		0x33,
		...fieldBytes(1, peerBaseKey),
		...fieldVarint(2, 0),
		...fieldBytes(4, new Uint8Array([1, 2, 3])),
		0, 0, 0, 0, 0, 0, 0, 0
	])
	const withMessage = new Uint8Array([
		0x33,
		...fieldVarint(1, 600),
		...fieldBytes(2, peerBaseKey),
		...fieldBytes(3, peerIdentity.publicKey),
		...fieldBytes(4, inner),
		...fieldVarint(5, 255),
		...fieldVarint(6, 1)
	])
	await assert.rejects(
		provider.decryptFromPeer(B_PEER, 'pkmsg', withMessage),
		(err) => isSignalError(err) && err.code !== 'signal/invalid-ciphertext'
	)

	const { a, b } = await pairedPeers()
	const first = await b.encryptForPeer(A_PEER, buildOutgoing({ text: 'asli' }).protoBytes)
	assert.equal(first.kind, 'pkmsg')
	const plain = await a.decryptFromPeer(B_PEER, first.kind, first.body)
	assert.equal(new TextDecoder().decode(plain), new TextDecoder().decode(buildOutgoing({ text: 'asli' }).protoBytes))
})

// ---- HB-609 addendum 14 ---------------------------------------------------------

test('HB-609 add. 14: msg bodies with an incompatible version byte are refused as signal/invalid-ciphertext', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	// Each body is long enough and carries a decodable span, so
	// only the version byte can refuse it: 0x11 (current 1),
	// 0x23 (current 2), 0x34 (minimum 4), 0xff (current 15,
	// minimum 15) all violate the tuple (current >= 3, min <= 3).
	for (const version of [0x11, 0x23, 0x34, 0xff]) {
		const body = new Uint8Array([version, ...fieldBytes(1, [1, 2, 3]), 0, 0, 0, 0, 0, 0, 0, 0])
		await assert.rejects(provider.decryptFromPeer(B_PEER, 'msg', body), isInvalidCiphertext, `version 0x${version.toString(16)} must be refused`)
	}
})

test('HB-609 add. 14: msg bodies of 9 bytes or fewer are refused as signal/invalid-ciphertext', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	// A valid ratchet body needs at least 10 bytes (1 version +
	// at least 1 span byte + 8 MAC); these carry a COMPATIBLE
	// version byte, so only the size check can refuse them.
	await assert.rejects(provider.decryptFromPeer(B_PEER, 'msg', new Uint8Array([0x33, 0x0a, 0x00])), isInvalidCiphertext)
	await assert.rejects(provider.decryptFromPeer(B_PEER, 'msg', new Uint8Array([0x33, 0x0a, 0x02, 0xaa, 0xbb, 0, 0, 0, 0])), isInvalidCiphertext)
})

test('HB-609 add. 14 controls: compatible bodies still reach the engine exactly as before', async () => {
	const { a, b } = await pairedPeers()
	// Establish both sessions with a genuine round trip.
	const first = await b.encryptForPeer(A_PEER, buildOutgoing({ text: 'satu' }).protoBytes)
	await a.decryptFromPeer(B_PEER, first.kind, first.body)
	const reply = await a.encryptForPeer(B_PEER, buildOutgoing({ text: 'balasan' }).protoBytes)
	await b.decryptFromPeer(A_PEER, reply.kind, reply.body)

	// 0x43 (current 4, minimum 3) is COMPATIBLE under the tuple
	// rule: the mirror must pass it to the engine, whose failure
	// (no such session message / bad MAC) is not this refusal.
	// The body carries well-formed fields (a real public key as
	// field 1, a counter, a non-empty ciphertext) so only the
	// version rule can refuse it — HB-609 addenda 15/19/24 in
	// release 3.0.9 widened the mirror to refuse the malformed
	// field shapes the original synthetic body used.
	const bIdentity = await b.identityKeyPair()
	const compatible43 = new Uint8Array([
		0x43,
		...fieldBytes(1, bIdentity.publicKey),
		...fieldVarint(2, 0),
		...fieldBytes(4, new Uint8Array([1, 2, 3])),
		0, 0, 0, 0, 0, 0, 0, 0
	])
	// Batch 3.0.25 amendment (HB-609 add. 41/add. 84): a MAC
	// failure on a fresh receiving chain is now classified a
	// content failure (invalid-ciphertext) by the Bad-MAC arm,
	// so the compatible body is refused for its MAC — the
	// version rule still passes it (the refusal names the MAC,
	// not the version tuple).
	await assert.rejects(
		b.decryptFromPeer(A_PEER, 'msg', compatible43),
		(err) => isSignalError(err) && err.code === 'signal/invalid-ciphertext' && /MAC/.test(err.message)
	)

	// A compatible-version msg with a corrupt span is still
	// refused via the walk (the pre-existing mirror behaviour).
	await assert.rejects(
		b.decryptFromPeer(A_PEER, 'msg', new Uint8Array([0x33, 0x0a, 0x7f, 0x01, 0, 0, 0, 0, 0, 0, 0, 0])),
		isInvalidCiphertext
	)

	// A healthy genuine msg body still decrypts.
	const second = await b.encryptForPeer(A_PEER, buildOutgoing({ text: 'dua' }).protoBytes)
	assert.equal(second.kind, 'msg')
	const plain = await a.decryptFromPeer(B_PEER, second.kind, second.body)
	assert.equal(new TextDecoder().decode(plain), new TextDecoder().decode(buildOutgoing({ text: 'dua' }).protoBytes))
})
