// fix325-coord13-boundedmap-ceiling.test.mjs — COORD13 (batch 3.0.25)
//
// Item 385 (HB-974 addendum 56): a BoundedMap entry
//   stamped already-expired by the epoch-ceiling rule
//   (expiry past MAX_EPOCH_MS stamps 0) consumed a
//   capacity slot, so the eviction loop evicted a live
//   LRU entry — and notified it as a capacity eviction —
//   for a slot the dead entry never held. The set now
//   prunes again after the insert, so a dead-on-arrival
//   entry consumes no slot.
//
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { BoundedMap } from '../dist/esm/store/bounded-map.js'

const MAX_EPOCH_MS = 4_102_444_800_000

test('item 385 (HB-974 add. 56): a ceiling-stamped dead entry evicts no live entry', () => {
	let now = MAX_EPOCH_MS - 70_000
	const evicted = []
	const map = new BoundedMap({
		maxEntries: 2,
		ttlMs: 60_000,
		now: () => now,
		onEvict: (key) => evicted.push(key)
	})
	map.set('a', 'A')
	map.set('b', 'B')
	// One TTL window below the ceiling the next stamp
	// (now + ttl) crosses it and is stamped 0 — dead on
	// arrival. It must not evict the live LRU entry.
	now = MAX_EPOCH_MS - 20_000
	map.set('c', 'C')
	assert.deepEqual(evicted, [], 'no capacity eviction may be notified for a dead entry')
	assert.equal(map.get('a'), 'A', 'the live LRU entry survives')
	assert.equal(map.get('b'), 'B')
	assert.equal(map.get('c'), undefined, 'the dead entry itself is not retained')
	assert.equal(map.size, 2)
})

test('item 385 control: a live entry over capacity still evicts the LRU entry', () => {
	let now = 1_000_000
	const evicted = []
	const map = new BoundedMap({
		maxEntries: 2,
		ttlMs: 60_000,
		now: () => now,
		onEvict: (key) => evicted.push(key)
	})
	map.set('a', 'A')
	map.set('b', 'B')
	map.set('c', 'C')
	assert.deepEqual(evicted, ['a'])
	assert.equal(map.get('a'), undefined)
	assert.equal(map.get('c'), 'C')
	now += 1
	assert.equal(map.size, 2)
})

test('item 385 control: replacing a live entry with a dead stamp expires the key', () => {
	let now = MAX_EPOCH_MS - 70_000
	const map = new BoundedMap({ maxEntries: 2, ttlMs: 60_000, now: () => now })
	map.set('a', 'A')
	map.set('b', 'B')
	now = MAX_EPOCH_MS - 20_000
	map.set('a', 'A2')
	assert.equal(map.get('a'), undefined, 'the dead-stamped replacement is already expired')
	assert.equal(map.get('b'), 'B', 'the other live entry is untouched')
})
