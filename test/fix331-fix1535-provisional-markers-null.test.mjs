// fix1535 — HB-1004 addendum 358:
// hasProvisionalPairingMarkers(null) threw a raw
// TypeError. A value that cannot answer whether it
// carries markers now takes the structured
// bad-credentials verdict.

import assert from 'node:assert/strict'
import test from 'node:test'

import { generateX25519KeyPair, hasProvisionalPairingMarkers, normalizeCredentials } from '../dist/esm/kernel/session/index.js'

const pair = () => {
	const kp = generateX25519KeyPair()
	return { public: kp.publicKey.toString('base64'), private: kp.privateKey.toString('base64') }
}

test('non-record creds refuse structured', () => {
	for (const bad of [null, undefined, 42, 'creds', []]) {
		assert.throws(
			() => hasProvisionalPairingMarkers(bad),
			(err) => err?.code === 'session/bad-credentials' && err?.name !== 'TypeError'
		)
	}
})

test('throwing marker getter refuses structured', () => {
	const hostile = {}
	Object.defineProperty(hostile, 'pairingCode', {
		get() {
			throw new Error('getter boom')
		}
	})
	assert.throws(() => hasProvisionalPairingMarkers(hostile), (err) => err?.code === 'session/bad-credentials')
})

test('real creds answer by their markers', () => {
	const plain = normalizeCredentials({ identityKey: pair(), noiseKey: pair(), registrationId: 42 })
	assert.equal(hasProvisionalPairingMarkers(plain), false)
	const staged = normalizeCredentials({
		identityKey: pair(),
		noiseKey: pair(),
		registrationId: 42,
		pairingCode: 'ABCD1234',
		pairingEphemeralKeyPair: pair()
	})
	assert.equal(hasProvisionalPairingMarkers(staged), true)
})
