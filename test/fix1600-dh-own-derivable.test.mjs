// fix1600-dh-own-derivable.test.mjs — batch 3.0.32 item 32
// HB-974 addendum 87: the own-side DH gate judged length and
// pair consistency only. Two clamp-zero twin keys derive the
// same public key and the same shared secret against any
// peer — a secret anyone can recompute, because the clamped
// scalar (2^254) is public knowledge.

import assert from 'node:assert/strict'
import test from 'node:test'

import { deriveX25519PublicKey, generateX25519KeyPair, x25519SharedSecret } from '../dist/esm/kernel/session/crypto.js'

const hasCode = (code) => (err) => err && err.code === code

const twinPair = (byte0, byte31) => {
	const privateKey = new Uint8Array(32)
	privateKey[0] = byte0
	privateKey[31] = byte31
	return { publicKey: deriveX25519PublicKey(privateKey), privateKey }
}

test('HB-974 add. 87: a publicly-derivable own pair refuses before DH runs', () => {
	const peer = generateX25519KeyPair()
	for (const own of [twinPair(0, 0), twinPair(3, 0x80), twinPair(8, 0x40)]) {
		assert.throws(() => x25519SharedSecret(own, peer.publicKey), hasCode('session/bad-key-material'))
	}
})

test('HB-974 add. 87: genuine pairs still agree, symmetrically', () => {
	const a = generateX25519KeyPair()
	const b = generateX25519KeyPair()
	const secretA = x25519SharedSecret(a, b.publicKey)
	const secretB = x25519SharedSecret(b, a.publicKey)
	assert.equal(secretA.length, 32)
	assert.deepEqual([...secretA], [...secretB])
})
