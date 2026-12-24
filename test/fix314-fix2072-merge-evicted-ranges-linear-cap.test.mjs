// fix2072 (HB-982 addendum 240): mergeEvictedRanges coarsening
// rescanned and spliced once per reduction — quadratic, so a
// foreign sparse range list froze the event loop. It now
// bridges the smallest gaps in one sort, identical result.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MAX_EVICTED_RANGES, mergeEvictedRanges } from '../dist/esm/signal/signal-store.js'

test('fix2072: 40000 disjoint ranges coarsen to the cap without the quadratic stall', () => {
	const ranges = Array.from({ length: 40_000 }, (_, index) => ({
		from: index * 10,
		through: index * 10 + 1
	}))
	const started = Date.now()
	const merged = mergeEvictedRanges(ranges)
	const elapsed = Date.now() - started
	assert.equal(merged.length, MAX_EVICTED_RANGES)
	assert.ok(elapsed < 3000, `coarsening took ${elapsed}ms`)
	// Every evicted iteration stays covered: first and last
	// ranges survive as the outer bounds.
	assert.equal(merged[0].from, 0)
	assert.equal(merged[merged.length - 1].through, 39_999 * 10 + 1)
})

test('fix2072 control: closest pairs bridge first, ties lowest index first', () => {
	// 258 ranges: gaps of 2 everywhere except one gap of 100
	// after index 10 and one gap of 50 after index 200. Two
	// bridges are needed; both take gap-2 pairs, lowest first,
	// so the wide gaps survive as boundaries.
	const ranges = []
	let cursor = 0
	for (let index = 0; index < 258; index += 1) {
		ranges.push({ from: cursor, through: cursor })
		cursor += index === 10 ? 100 : index === 200 ? 50 : 2
	}
	const merged = mergeEvictedRanges(ranges)
	assert.equal(merged.length, MAX_EVICTED_RANGES)
	assert.ok(merged.some((range) => range.through === ranges[10].through), 'wide gap after index 10 survives')
	assert.ok(merged.some((range) => range.from === ranges[11].from), 'range after the wide gap starts a segment')
	assert.ok(merged.some((range) => range.through === ranges[200].through), 'gap after index 200 survives')
})

test('fix2072 control: overlapping and adjacent ranges still merge plainly', () => {
	assert.deepEqual(
		mergeEvictedRanges([
			{ from: 5, through: 9 },
			{ from: 0, through: 4 },
			{ from: 20, through: 22 }
		]),
		[
			{ from: 0, through: 9 },
			{ from: 20, through: 22 }
		]
	)
})
