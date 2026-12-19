// fix1599-sparse-derivable-key.test.mjs — batch 3.0.32 item 31
// HB-974 addendum 86: the publicly-derivable predicate named
// only the exact clamp-zero family and uniform fill. A sparse
// scalar (byte0=8, byte31=0x40 — clamped to 2^254 + 8) passed
// and normalized as an identity whose private half anyone can
// enumerate from its public key.

import assert from 'node:assert/strict'
import test from 'node:test'

import { deriveX25519PublicKey, generateX25519KeyPair, isPubliclyDerivableX25519PrivateKey } from '../dist/esm/kernel/session/crypto.js'
import { normalizeCredentials } from '../dist/esm/kernel/session/creds.js'

const hasCode = (code) => (err) => err && err.code === code

const sparsePrivate = (entries) => {
	const key = new Uint8Array(32)
	for (const [index, value] of entries) {
		key[index] = value
	}

	return key
}

test('HB-974 add. 86: sparse clamped scalars are publicly derivable', () => {
	assert.equal(isPubliclyDerivableX25519PrivateKey(sparsePrivate([[0, 8], [31, 0x40]])), true)
	assert.equal(isPubliclyDerivableX25519PrivateKey(sparsePrivate([[0, 0x18], [1, 0x22], [31, 0x40]])), true)
	assert.equal(isPubliclyDerivableX25519PrivateKey(sparsePrivate([[5, 0x80], [31, 0x40]])), true)
	// The clamp-zero family stays inside the predicate.
	assert.equal(isPubliclyDerivableX25519PrivateKey(sparsePrivate([])), true)
	assert.equal(isPubliclyDerivableX25519PrivateKey(sparsePrivate([[0, 3], [31, 0x80]])), true)
	// Uniform fill stays inside the predicate.
	assert.equal(isPubliclyDerivableX25519PrivateKey(new Uint8Array(32).fill(0x55)), true)
})

test('HB-974 add. 86: genuine keys are not derivable', () => {
	for (let round = 0; round < 8; round += 1) {
		assert.equal(isPubliclyDerivableX25519PrivateKey(generateX25519KeyPair().privateKey), false)
	}
})

test('HB-974 add. 86: a sparse identity refuses at the creds boundary', () => {
	const sparse = sparsePrivate([[0, 8], [31, 0x40]])
	const noise = generateX25519KeyPair()
	assert.throws(
		() =>
			normalizeCredentials({
				identityKey: { public: deriveX25519PublicKey(sparse), private: sparse },
				noiseKey: { public: noise.publicKey, private: noise.privateKey },
				registrationId: 1234
			}),
		hasCode('session/bad-credentials')
	)
})
