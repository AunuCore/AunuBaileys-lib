// fix2329 (HB-625 addendum 35): lawful signed-pre-key bytes
// carrying a definitive field were accepted as a consistent
// signature. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider } from '../dist/esm/signal/index.js'
import { assertSignedPreKeySignatureConsistent } from '../dist/esm/signal/signal-store.js'

const provider = new EngineSignalProvider()
const identity = await provider.identityKeyPair()
const signed = await provider.generateSignedPreKey(1)

const withField = (bytes, field, value) => {
	const copy = new Uint8Array(bytes)
	copy[field] = value
	return copy
}

const fail = (reason) => {
	throw new Error(reason)
}

test('fix2329: definitive public, signature or identity bytes fail', () => {
	assert.throws(
		() =>
			assertSignedPreKeySignatureConsistent(
				withField(signed.keyPair.publicKey, 'error', 'store unavailable'),
				signed.signature,
				identity.publicKey,
				fail
			),
		/definitive refusal/
	)
	assert.throws(
		() =>
			assertSignedPreKeySignatureConsistent(
				signed.keyPair.publicKey,
				withField(signed.signature, 'errors', [{ message: 'store unavailable' }]),
				identity.publicKey,
				fail
			),
		/definitive refusal/
	)
	assert.throws(
		() =>
			assertSignedPreKeySignatureConsistent(
				signed.keyPair.publicKey,
				signed.signature,
				withField(identity.publicKey, 'acknowledged', false),
				fail
			),
		/definitive refusal/
	)
})

test('fix2329: definitive bytes fail even with no stored identity to verify against', () => {
	assert.throws(
		() => assertSignedPreKeySignatureConsistent(withField(signed.keyPair.publicKey, 'error', 'store unavailable'), signed.signature, undefined, fail),
		/definitive refusal/
	)
})

test('fix2329 control: a plain genuine signature still passes', () => {
	assertSignedPreKeySignatureConsistent(signed.keyPair.publicKey, signed.signature, identity.publicKey, fail)
	assertSignedPreKeySignatureConsistent(signed.keyPair.publicKey, signed.signature, undefined, fail)
})

test('fix2329 control: empty definitive fields stay lawful', () => {
	const publicKey = withField(signed.keyPair.publicKey, 'error', '')
	publicKey.errors = []
	assertSignedPreKeySignatureConsistent(publicKey, signed.signature, identity.publicKey, fail)
})

test('fix2329 contrast: an error-only public key keeps the fail verdict', () => {
	assert.throws(
		() => assertSignedPreKeySignatureConsistent({ error: 'store unavailable' }, signed.signature, identity.publicKey, fail),
		/does not verify|definitive refusal/
	)
})
