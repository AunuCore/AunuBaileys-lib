// fix2382 (HB-609 addendum 168): lawful key bytes carrying a
// definitive field were judged lawful by the low-order and
// publicly-derivable key predicates (false = not low-order /
// not publicly derivable). Both refusal verdicts are true.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider } from '../dist/esm/signal/index.js'
import { isLowOrderCurvePoint, isPubliclyDerivablePrivateKey } from '../dist/esm/signal/signal-store.js'

const identity = await new EngineSignalProvider().identityKeyPair()

const withField = (bytes, field, value) => {
	const copy = new Uint8Array(bytes)
	copy[field] = value
	return copy
}

test('fix2382: isLowOrderCurvePoint answers true for definitive bytes', () => {
	const u = identity.publicKey.slice(1)
	assert.equal(isLowOrderCurvePoint(withField(u, 'error', 'store unavailable')), true)
	assert.equal(isLowOrderCurvePoint(withField(u, 'errors', [{ message: 'store unavailable' }])), true)
	assert.equal(isLowOrderCurvePoint(withField(u, 'acknowledged', false)), true)
})

test('fix2382: isPubliclyDerivablePrivateKey answers true for definitive bytes', () => {
	assert.equal(isPubliclyDerivablePrivateKey(withField(identity.privateKey, 'error', 'store unavailable')), true)
	assert.equal(isPubliclyDerivablePrivateKey(withField(identity.privateKey, 'errors', [{ message: 'failed' }])), true)
	assert.equal(isPubliclyDerivablePrivateKey(withField(identity.privateKey, 'acknowledged', false)), true)
})

test('fix2382 control: plain lawful bytes keep their false verdicts', () => {
	assert.equal(isLowOrderCurvePoint(identity.publicKey.slice(1)), false)
	assert.equal(isPubliclyDerivablePrivateKey(identity.privateKey), false)
})

test('fix2382 control: empty definitive fields and a throwing getter stay lawful', () => {
	const u = withField(identity.publicKey.slice(1), 'error', '')
	u.errors = []
	u.acknowledged = true
	assert.equal(isLowOrderCurvePoint(u), false)
	assert.equal(isPubliclyDerivablePrivateKey(withField(identity.privateKey, 'error', 0)), false)
	const throwing = new Uint8Array(identity.privateKey)
	Object.defineProperty(throwing, 'error', {
		get() {
			throw new Error('getter failed')
		}
	})
	assert.equal(isPubliclyDerivablePrivateKey(throwing), false)
})

test('fix2382 contrast: error-only values keep their verdicts', () => {
	assert.equal(isLowOrderCurvePoint({ error: 'store unavailable' }), true)
	assert.equal(isPubliclyDerivablePrivateKey({ error: 'store unavailable' }), false)
})
