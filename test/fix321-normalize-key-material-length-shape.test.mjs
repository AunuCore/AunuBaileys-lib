// fix321-normalize-key-material-length-shape.test.mjs — HB-1004 add. 183.
// normalizeKeyMaterial used expectedLength raw in Math.ceil/templates:
// a Symbol expectedLength threw a raw TypeError without a code.

import assert from 'node:assert/strict'
import test from 'node:test'

import { normalizeKeyMaterial } from '../dist/esm/kernel/session/index.js'

const isStructured = (err) =>
	err && typeof err.code === 'string' && err.code === 'session/bad-key-material' && !(err instanceof TypeError)

test('HB-1004 add. 183: Symbol expectedLength is a structured refusal', () => {
	assert.throws(() => normalizeKeyMaterial(new Uint8Array(32), Symbol('len'), 'key'), isStructured)
})

test('HB-1004 add. 183: fractional/negative/NaN expectedLength is a structured refusal', () => {
	for (const bad of [2.5, -1, Number.NaN, Number.POSITIVE_INFINITY, '32', undefined]) {
		assert.throws(() => normalizeKeyMaterial(new Uint8Array(32), bad, 'key'), isStructured, String(bad))
	}
})

test('HB-1004 add. 183 control: a valid length still normalizes', () => {
	const out = normalizeKeyMaterial(new Uint8Array(32).fill(7), 32, 'key')
	assert.equal(out.length, 32)
	assert.equal(out[0], 7)
})
