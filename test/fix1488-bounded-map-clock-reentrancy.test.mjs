// fix1488-bounded-map-clock-reentrancy.test.mjs — HB-974
// addendum 78 (batch 3.0.31 item 20): BoundedMap.get()/has()
// judged expiry through the host clock, then refreshed
// recency with delete+set of the stale entry snapshot — a
// clock that reentrantly deleted the key saw it resurrected,
// and a replacement value was overwritten by the stale
// entry. Both now verify the judged entry is still installed
// before refreshing.

import assert from 'node:assert/strict'
import test from 'node:test'

import { BoundedMap } from '../dist/esm/store/bounded-map.js'

test('get: a clock-side delete during the expiry read stays deleted', () => {
	let armed = false
	const map = new BoundedMap({
		maxEntries: 4,
		ttlMs: 60_000,
		now: () => {
			if (armed) {
				armed = false
				map.delete('k')
			}
			return 1_000
		}
	})
	map.set('k', 'v1')
	armed = true
	assert.equal(map.get('k'), undefined)
	assert.equal(map.size, 0)
	assert.equal(map.get('k'), undefined)
})

test('get: a clock-side replacement is answered, not overwritten', () => {
	let armed = false
	const map = new BoundedMap({
		maxEntries: 4,
		ttlMs: 60_000,
		now: () => {
			if (armed) {
				armed = false
				map.set('k', 'v2-new')
			}
			return 1_000
		}
	})
	map.set('k', 'v1-old')
	armed = true
	assert.equal(map.get('k'), 'v2-new')
	assert.equal(map.get('k'), 'v2-new')
})

test('has: a clock-side delete during the expiry read stays deleted', () => {
	let armed = false
	const map = new BoundedMap({
		maxEntries: 4,
		ttlMs: 60_000,
		now: () => {
			if (armed) {
				armed = false
				map.delete('k')
			}
			return 1_000
		}
	})
	map.set('k', 'v1')
	armed = true
	assert.equal(map.has('k'), false)
	assert.equal(map.size, 0)
})

test('control: plain TTL get/has stay healthy', () => {
	const map = new BoundedMap({ maxEntries: 4, ttlMs: 60_000, now: () => 1_000 })
	map.set('k', 'v1')
	assert.equal(map.get('k'), 'v1')
	assert.equal(map.has('k'), true)
	assert.equal(map.size, 1)
})
