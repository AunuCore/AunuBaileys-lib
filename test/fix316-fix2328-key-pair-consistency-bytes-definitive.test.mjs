// fix2328 (HB-625 addendum 34): lawful key-pair bytes
// carrying a definitive field were accepted as a consistent
// pair. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider } from '../dist/esm/signal/index.js'
import { assertKeyPairConsistent, isKeyPairConsistent } from '../dist/esm/signal/signal-store.js'

const pair = await new EngineSignalProvider().identityKeyPair()

const withField = (bytes, field, value) => {
	const copy = new Uint8Array(bytes)
	copy[field] = value
	return copy
}

const fail = (reason) => {
	throw new Error(reason)
}

test('fix2328: isKeyPairConsistent answers false for definitive public or private bytes', () => {
	assert.equal(isKeyPairConsistent(withField(pair.publicKey, 'error', 'store unavailable'), pair.privateKey), false)
	assert.equal(isKeyPairConsistent(pair.publicKey, withField(pair.privateKey, 'errors', [{ message: 'store unavailable' }])), false)
	assert.equal(isKeyPairConsistent(withField(pair.publicKey, 'acknowledged', false), pair.privateKey), false)
	assert.equal(isKeyPairConsistent(pair.publicKey, withField(pair.privateKey, 'acknowledged', false)), false)
})

test('fix2328: assertKeyPairConsistent fails for definitive bytes', () => {
	assert.throws(
		() => assertKeyPairConsistent(withField(pair.publicKey, 'error', 'store unavailable'), pair.privateKey, fail, 'identity'),
		/not the pair/
	)
	assert.throws(
		() => assertKeyPairConsistent(pair.publicKey, withField(pair.privateKey, 'error', 'store unavailable'), fail, 'identity'),
		/not the pair/
	)
})

test('fix2328 control: a plain genuine pair is still consistent', () => {
	assert.equal(isKeyPairConsistent(pair.publicKey, pair.privateKey), true)
	assertKeyPairConsistent(pair.publicKey, pair.privateKey, fail, 'identity')
})

test('fix2328 control: empty definitive fields stay lawful', () => {
	const publicKey = withField(pair.publicKey, 'error', '')
	publicKey.errors = []
	const privateKey = withField(pair.privateKey, 'acknowledged', true)
	assert.equal(isKeyPairConsistent(publicKey, privateKey), true)
})

test('fix2328 contrast: error-only bytes keep the false and fail verdicts', () => {
	assert.equal(isKeyPairConsistent({ error: 'store unavailable' }, pair.privateKey), false)
	assert.throws(() => assertKeyPairConsistent({ error: 'store unavailable' }, pair.privateKey, fail, 'identity'), /not the pair/)
})
