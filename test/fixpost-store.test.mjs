// Regression tests for HB-602: BoundedMap must sanitize its clock
// output at the boundary — a non-finite reading must never make a TTL
// entry immortal.

import assert from 'node:assert/strict'
import test from 'node:test'

import { BoundedMap } from '../dist/esm/store/index.js'

test('HB-602: a NaN clock cannot make a TTL entry immortal', () => {
	const map = new BoundedMap({ maxEntries: 10, ttlMs: 50, now: () => Number.NaN })
	map.set('k', 'v')
	assert.equal(map.get('k'), undefined)
	assert.equal(map.size, 0)
})

test('HB-602: an Infinity clock cannot make a TTL entry immortal', () => {
	const map = new BoundedMap({ maxEntries: 10, ttlMs: 50, now: () => Number.POSITIVE_INFINITY })
	map.set('k', 'v')
	assert.equal(map.get('k'), undefined)
	assert.equal(map.size, 0)
})

test('HB-602: a clock that breaks after a healthy write still expires the entry', () => {
	let broken = false
	const map = new BoundedMap({
		maxEntries: 10,
		ttlMs: 50,
		now: () => (broken ? Number.NaN : 1000)
	})
	map.set('k', 'v')
	assert.equal(map.get('k'), 'v')
	broken = true
	assert.equal(map.get('k'), undefined)
	assert.equal(map.size, 0)
})

test('HB-602 control: a sane clock still expires entries exactly at the TTL', () => {
	let t = 1000
	const map = new BoundedMap({ maxEntries: 10, ttlMs: 50, now: () => t })
	map.set('k', 'v')
	t = 1049
	assert.equal(map.get('k'), 'v')
	t = 1050
	assert.equal(map.get('k'), undefined)
	assert.equal(map.size, 0)
})
