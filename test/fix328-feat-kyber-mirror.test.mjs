// fix328-feat-kyber-mirror — batch 3.0.28 feature
// allocation (HB-1088): the recorded Kyber
// PreKeySignalMessage fields (7 = kyber pre-key id,
// 8 = kyber ciphertext) are shape-checked by the
// pre-key envelope mirror. A paired envelope passes
// the mirror (the engine then judges it); a half pair
// is refused as invalid-ciphertext before the engine.
// The PQ ratchet itself remains a product decision
// (D-2937-A) — this pins only the envelope shape.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SignalError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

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

const isInvalidCiphertext = (err) => err instanceof SignalError && err.code === 'signal/invalid-ciphertext'

const envelopeWith = async (kyberFields) => {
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
	return new Uint8Array([
		0x33,
		...fieldVarint(1, 600),
		...fieldBytes(2, peerBaseKey),
		...fieldBytes(3, peerIdentity.publicKey),
		...fieldBytes(4, inner),
		...fieldVarint(5, 255),
		...fieldVarint(6, 1),
		...kyberFields
	])
}

test('feat: a paired kyber envelope passes the mirror to the engine', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	const paired = await envelopeWith([...fieldVarint(7, 42), ...fieldBytes(8, new Uint8Array(64).fill(5))])
	await assert.rejects(
		provider.decryptFromPeer('628222', 'pkmsg', paired),
		(err) => err instanceof SignalError && err.code !== 'signal/invalid-ciphertext'
	)
})

test('feat: malformed kyber shapes are refused; a lone field 7 keeps engine tolerance', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	// HB-609 addendum 97 control parity: a lone complete
	// field 7 is tolerated by the engine and must reach
	// it — the mirror judges shape, never pairing.
	const idOnly = await envelopeWith(fieldVarint(7, 42))
	await assert.rejects(
		provider.decryptFromPeer('628222', 'pkmsg', idOnly),
		(err) => err instanceof SignalError && err.code !== 'signal/invalid-ciphertext'
	)
	// A kyber id outside the key-id domain is refused.
	const badId = await envelopeWith([...fieldVarint(7, 0), ...fieldBytes(8, new Uint8Array(64).fill(5))])
	await assert.rejects(provider.decryptFromPeer('628222', 'pkmsg', badId), isInvalidCiphertext)
	// An empty kyber ciphertext is refused.
	const emptyCiphertext = await envelopeWith([...fieldVarint(7, 42), ...fieldBytes(8, new Uint8Array(0))])
	await assert.rejects(provider.decryptFromPeer('628222', 'pkmsg', emptyCiphertext), isInvalidCiphertext)
})
