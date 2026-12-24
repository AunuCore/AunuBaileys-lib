// fix2326 (HB-627 addendum 40): a lawful evicted-range array
// or entry carrying a definitive field was accepted and used
// by the range helpers. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { evictedRangesContain, mergeEvictedRanges, noteEvictedRange } from '../dist/esm/signal/signal-store.js'

const withField = (value, field, fieldValue) => {
	value[field] = fieldValue
	return value
}

test('fix2326: mergeEvictedRanges refuses a definitive array or entry', () => {
	assert.throws(
		() => mergeEvictedRanges(withField([{ from: 0, through: 5 }], 'error', 'store unavailable')),
		(err) => err.code === 'signal/invalid-record'
	)
	assert.throws(
		() => mergeEvictedRanges([withField({ from: 0, through: 5 }, 'errors', [{ message: 'store unavailable' }])]),
		(err) => err.code === 'signal/invalid-record'
	)
	assert.throws(
		() => mergeEvictedRanges([withField({ from: 0, through: 5 }, 'acknowledged', false)]),
		(err) => err.code === 'signal/invalid-record'
	)
})

test('fix2326: noteEvictedRange refuses a definitive array or entry', () => {
	assert.throws(
		() => noteEvictedRange(withField([{ from: 0, through: 1 }], 'error', 'store unavailable'), 2, 3),
		(err) => err.code === 'signal/invalid-record'
	)
	assert.throws(
		() => noteEvictedRange([withField({ from: 0, through: 1 }, 'acknowledged', false)], 2, 3),
		(err) => err.code === 'signal/invalid-record'
	)
	// Even the no-op span copies the ranges back, so it judges too.
	assert.throws(
		() => noteEvictedRange(withField([{ from: 0, through: 1 }], 'errors', ['store unavailable']), 3, 2),
		(err) => err.code === 'signal/invalid-record'
	)
})

test('fix2326: evictedRangesContain answers false for a definitive array or entry', () => {
	assert.equal(evictedRangesContain(withField([{ from: 0, through: 5 }], 'error', 'store unavailable'), 3), false)
	assert.equal(evictedRangesContain([withField({ from: 0, through: 5 }, 'acknowledged', false)], 3), false)
})

test('fix2326 control: plain ranges still merge, note and contain', () => {
	assert.deepEqual(mergeEvictedRanges([{ from: 3, through: 5 }, { from: 0, through: 2 }]), [{ from: 0, through: 5 }])
	assert.deepEqual(noteEvictedRange([{ from: 0, through: 1 }], 2, 2), [{ from: 0, through: 2 }])
	assert.equal(evictedRangesContain([{ from: 0, through: 5 }], 3), true)
})

test('fix2326 control: empty definitive fields stay lawful', () => {
	const ranges = withField([withField({ from: 0, through: 5 }, 'errors', [])], 'error', '')
	ranges[0].acknowledged = true
	assert.deepEqual(mergeEvictedRanges(ranges), [{ from: 0, through: 5 }])
	assert.equal(evictedRangesContain(ranges, 3), true)
})

test('fix2326 control: a throwing error getter is not definitive', () => {
	const ranges = [{ from: 0, through: 5 }]
	Object.defineProperty(ranges, 'error', {
		get() {
			throw new Error('getter failed')
		}
	})
	assert.deepEqual(mergeEvictedRanges(ranges), [{ from: 0, through: 5 }])
})

test('fix2326 contrast: error-only ranges keep the structured or false verdict', () => {
	assert.throws(() => mergeEvictedRanges({ error: 'store unavailable' }), (err) => err.code === 'signal/invalid-record')
	assert.throws(() => noteEvictedRange({ error: 'store unavailable' }, 0, 1), (err) => err.code === 'signal/invalid-record')
	assert.equal(evictedRangesContain({ error: 'store unavailable' }, 0), false)
})
