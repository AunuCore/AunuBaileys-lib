// fix1566-boundedmap-delete-clock-replace.test.mjs — HB-974
// addendum 81 (batch 3.0.31 item 98): BoundedMap.delete
// judged expiry through the host clock, then deleted
// unconditionally — a replacement the clock installed during
// the judgement was destroyed while delete answered for the
// stale entry (in the expired facet it deleted a fresh
// replacement while answering false). Delete now removes
// only the entry it judged.

import assert from 'node:assert/strict'
import test from 'node:test'

import { BoundedMap } from '../dist/esm/store/bounded-map.js'

test('delete: a clock-side replacement survives', () => {
	let armed = false
	let nowValue = 1_000
	const map = new BoundedMap({
		maxEntries: 4,
		ttlMs: 60_000,
		now: () => {
			if (armed) {
				armed = false
				map.set('k', 'new')
			}
			return nowValue
		}
	})
	map.set('k', 'old')
	armed = true
	assert.equal(map.delete('k'), true, 'the judged entry was present')
	assert.equal(map.get('k'), 'new', 'the replacement is a later write and survives')
	assert.equal(map.size, 1)
})

test('delete: an expired entry replaced in-clock keeps its fresh replacement', () => {
	let armed = false
	let nowValue = 1_000
	const map = new BoundedMap({
		maxEntries: 4,
		ttlMs: 60_000,
		now: () => {
			if (armed) {
				armed = false
				map.set('k', 'fresh')
			}
			return nowValue
		}
	})
	map.set('k', 'old')
	nowValue = 1_000 + 60_001
	armed = true
	assert.equal(map.delete('k'), false, 'the judged entry was already expired')
	assert.equal(map.get('k'), 'fresh', 'the fresh replacement survives')
	assert.equal(map.size, 1)
})

test('control: plain delete removes and answers true', () => {
	const map = new BoundedMap({ maxEntries: 4, ttlMs: 60_000, now: () => 1_000 })
	map.set('k', 'v1')
	assert.equal(map.delete('k'), true)
	assert.equal(map.get('k'), undefined)
	assert.equal(map.size, 0)
})
