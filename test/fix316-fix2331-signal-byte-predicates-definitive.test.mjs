// fix2331 (HB-625 addendum 36): lawful bytes carrying a
// definitive field were accepted by the byte predicates and
// the byte measure. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider } from '../dist/esm/signal/index.js'
import { intrinsicByteLength, isCanonicalCurvePoint, isZeroOrErasedFillBytes } from '../dist/esm/signal/signal-store.js'

const identity = await new EngineSignalProvider().identityKeyPair()

const withField = (bytes, field, value) => {
	const copy = new Uint8Array(bytes)
	copy[field] = value
	return copy
}

test('fix2331: isCanonicalCurvePoint answers false for definitive bytes', () => {
	const u = identity.publicKey.slice(1)
	assert.equal(isCanonicalCurvePoint(withField(u, 'error', 'store unavailable')), false)
	assert.equal(isCanonicalCurvePoint(withField(u, 'acknowledged', false)), false)
})

test('fix2331: isZeroOrErasedFillBytes refuses definitive bytes as bad material', () => {
	// The refusal verdict of this predicate is true: every
	// caller refuses the material it answers true for, so a
	// definitive field must not launder fill (or any bytes)
	// into an accepted false.
	assert.equal(isZeroOrErasedFillBytes(withField(new Uint8Array(32), 'errors', [{ message: 'store unavailable' }])), true)
	assert.equal(isZeroOrErasedFillBytes(withField(new Uint8Array(32).fill(11), 'error', 'store unavailable')), true)
})

test('fix2331: intrinsicByteLength refuses definitive bytes as invalid-record', () => {
	assert.throws(
		() => intrinsicByteLength(withField(identity.publicKey, 'acknowledged', false)),
		(err) => err.code === 'signal/invalid-record'
	)
	assert.throws(
		() => intrinsicByteLength(withField(identity.publicKey, 'error', 'store unavailable')),
		(err) => err.code === 'signal/invalid-record'
	)
})

test('fix2331 control: plain bytes keep their verdicts', () => {
	assert.equal(isCanonicalCurvePoint(identity.publicKey.slice(1)), true)
	assert.equal(isZeroOrErasedFillBytes(new Uint8Array(32)), true)
	assert.equal(isZeroOrErasedFillBytes(new Uint8Array(32).fill(11)), false)
	assert.equal(intrinsicByteLength(identity.publicKey), 33)
})

test('fix2331 control: empty definitive fields and a throwing getter stay lawful', () => {
	const u = withField(identity.publicKey.slice(1), 'error', '')
	u.errors = []
	assert.equal(isCanonicalCurvePoint(u), true)
	assert.equal(intrinsicByteLength(withField(identity.publicKey, 'acknowledged', true)), 33)
	const throwing = new Uint8Array(identity.publicKey)
	Object.defineProperty(throwing, 'error', {
		get() {
			throw new Error('getter failed')
		}
	})
	assert.equal(intrinsicByteLength(throwing), 33)
})

test('fix2331 contrast: error-only bytes keep the false, false and invalid-record verdicts', () => {
	assert.equal(isCanonicalCurvePoint({ error: 'store unavailable' }), false)
	assert.equal(isZeroOrErasedFillBytes({ error: 'store unavailable' }), false)
	assert.throws(() => intrinsicByteLength({ error: 'store unavailable' }), (err) => err.code === 'signal/invalid-record')
})
