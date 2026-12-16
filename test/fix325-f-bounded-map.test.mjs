// fix325-f-bounded-map.test.mjs — Batch 3.0.25 regression
// tests (group F, store/auth/migration):
// - HB-982 add. 127: pruneExpired scanned the whole map
//   (one clock read per entry) on every set/size — filling
//   n TTL entries cost O(n²). The prune is amortized
//   against the earliest live expiry.
// - HB-974 add. 50: an entry stamped at the epoch ceiling
//   with a TTL outlived its TTL once the clock recovered
//   below the ceiling.
// - HB-729 add. 19: unknown BoundedMap option keys (a
//   `maxEntrie` cap, a `ttlMS` TTL) were silently dropped.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { BoundedMap } from '../dist/esm/store/bounded-map.js'

const hasCode = (code) => (err) => err && err.code === code

test('HB-982 add.127: set/size on a TTL map read the clock O(1) times, not per entry', () => {
	let clockReads = 0
	const now = () => {
		clockReads += 1
		return 1_700_000_000_000
	}
	const map = new BoundedMap({ maxEntries: 5000, ttlMs: 60_000, now })
	for (let index = 0; index < 2000; index += 1) {
		map.set(`k${index}`, index)
	}

	clockReads = 0
	map.set('one-more', 1)
	assert.ok(clockReads <= 3, `one set must not scan the map, got ${clockReads} clock reads`)

	clockReads = 0
	assert.equal(map.size, 2001)
	assert.ok(clockReads <= 3, `one size must not scan the map, got ${clockReads} clock reads`)
})

test('HB-982 add.127: expiry still prunes correctly after the amortized fast path', () => {
	let nowValue = 1_700_000_000_000
	const map = new BoundedMap({ maxEntries: 10, ttlMs: 1000, now: () => nowValue })
	map.set('a', 1)
	map.set('b', 2)
	nowValue += 500
	map.set('c', 3)
	nowValue += 600
	// a and b expired (age 1100), c is fresh (age 600).
	assert.equal(map.size, 1)
	assert.equal(map.get('c'), 3)
	assert.equal(map.get('a'), undefined)
	// A backward clock move cannot resurrect pruned entries
	// or hide live ones.
	nowValue -= 5000
	assert.equal(map.get('c'), 3)
})

test('HB-974 add.50: an entry stamped at the epoch ceiling expires instead of outliving its TTL', () => {
	const CEILING = 4_102_444_800_000
	let nowValue = CEILING
	const map = new BoundedMap({ maxEntries: 10, ttlMs: 1000, now: () => nowValue })
	map.set('at-ceiling', 1)
	assert.equal(map.get('at-ceiling'), undefined, 'a ceiling-stamped entry is already expired')
	nowValue = CEILING - 10_000
	assert.equal(map.get('at-ceiling'), undefined, 'the entry must not resurrect when the clock recovers')

	const zeroTtl = new BoundedMap({ maxEntries: 10, ttlMs: 0, now: () => nowValue })
	nowValue = CEILING
	zeroTtl.set('zero', 1)
	nowValue = CEILING - 10_000
	assert.equal(zeroTtl.get('zero'), undefined, 'a zero-TTL ceiling stamp stays expired')
})

test('HB-729 add.19: unknown BoundedMap option keys refuse instead of dropping the bound', () => {
	assert.throws(() => new BoundedMap({ maxEntries: 2, maxEntrie: 2 }), hasCode('config/invalid-options'))
	assert.throws(() => new BoundedMap({ maxEntries: 2, ttlMS: 1000 }), hasCode('config/invalid-options'))
	assert.throws(() => new BoundedMap({ maxEntries: 2, onEvic: () => {} }), hasCode('config/invalid-options'))
	const map = new BoundedMap({ maxEntries: 2, ttlMs: 1000, onEvict: () => {} })
	map.set('a', 1)
	assert.equal(map.get('a'), 1, 'the correctly spelled options still construct')
})
