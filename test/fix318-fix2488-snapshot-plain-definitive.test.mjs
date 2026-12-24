// fix2488 (HB-1004 addendum 405): the plain-value
// snapshot copied a definitive refusal field into the
// clean copy (record and nested) and accepted array /
// bytes nodes carrying one, so refused material was
// stored as lawful. Every snapshot node now refuses
// content/invalid-shape; empty refusal fields stay
// lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { snapshotPlainValue } from '../dist/esm/services/content.js'

const hasCode = (code) => (err) => err && err.code === code
const withFields = (value, refusal) => Object.assign(value, refusal)

test('fix2488 control: clean and empty-refusal values snapshot whole', () => {
	assert.deepEqual(snapshotPlainValue({ text: 'halo', nested: { n: 1 }, list: [1, 2] }), {
		text: 'halo',
		nested: { n: 1 },
		list: [1, 2]
	})
	for (const refusal of [{ error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		assert.deepEqual(snapshotPlainValue({ text: 'halo', ...refusal }), { text: 'halo', ...refusal })
		assert.deepEqual([...snapshotPlainValue(withFields(new Uint8Array([9]), refusal))], [9])
	}
})

test('fix2488: a definitive node at any depth refuses content/invalid-shape', () => {
	for (const refusal of [{ error: 'read refused' }, { acknowledged: false }, { errors: [{ message: 'read refused' }] }]) {
		assert.throws(() => snapshotPlainValue({ text: 'halo', ...refusal }), hasCode('content/invalid-shape'))
		assert.throws(() => snapshotPlainValue({ nested: { text: 'halo', ...refusal } }), hasCode('content/invalid-shape'))
		assert.throws(() => snapshotPlainValue({ list: withFields([1, 2], refusal) }), hasCode('content/invalid-shape'))
		assert.throws(() => snapshotPlainValue(withFields([1, 2], refusal)), hasCode('content/invalid-shape'))
		assert.throws(() => snapshotPlainValue(withFields(new Uint8Array([9]), refusal)), hasCode('content/invalid-shape'))
	}
})

test('fix2488 contrast: an error-only node refuses instead of copying the refusal', () => {
	assert.throws(() => snapshotPlainValue({ error: 'read refused' }), hasCode('content/invalid-shape'))
	assert.throws(() => snapshotPlainValue({ nested: { error: 'read refused' } }), hasCode('content/invalid-shape'))
})
