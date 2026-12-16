// fix325-k-boolfield-type-gate.test.mjs — Batch 3.0.25
// group K, item 154 (HB-513 addendum 2): ProtoWriter.boolField
// coerced any truthy host value to wire true ('false' and {}
// encoded 0801, null encoded 0800) while its three sibling
// writers refuse non-typed values structured. boolField now
// gates typeof boolean with session/bad-protobuf-value.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ProtoWriter, decodeClientPayload, encodeClientPayload } from '../dist/esm/kernel/session/index.js'

const hex = (bytes) => Buffer.from(bytes).toString('hex')

test('boolField refuses truthy non-booleans instead of encoding wire true', () => {
	for (const value of ['false', 'no', {}, [], 1, 0]) {
		assert.throws(
			() => new ProtoWriter().boolField(1, value),
			(error) => error.code === 'session/bad-protobuf-value',
			`value ${String(value)} must refuse structured`
		)
	}
})

test('boolField refuses null and undefined instead of encoding wire false', () => {
	for (const value of [null, undefined]) {
		assert.throws(() => new ProtoWriter().boolField(1, value), (error) => error.code === 'session/bad-protobuf-value')
	}
})

test('boolField still encodes real booleans', () => {
	assert.equal(hex(new ProtoWriter().boolField(1, true).finish()), '0801')
	assert.equal(hex(new ProtoWriter().boolField(1, false).finish()), '0800')
})

test("encodeClientPayload refuses a config-string passive instead of flipping it true", () => {
	assert.throws(
		() => encodeClientPayload({ username: 12345, passive: 'false' }),
		(error) => error.code === 'session/bad-protobuf-value'
	)
	assert.throws(
		() => encodeClientPayload({ username: 12345, pull: 'no' }),
		(error) => error.code === 'session/bad-protobuf-value'
	)
})

test('encodeClientPayload still round-trips real booleans', () => {
	const decoded = decodeClientPayload(encodeClientPayload({ username: 12345, passive: true, pull: false }))
	assert.equal(decoded.passive, true)
	assert.equal(decoded.pull, false)
})
