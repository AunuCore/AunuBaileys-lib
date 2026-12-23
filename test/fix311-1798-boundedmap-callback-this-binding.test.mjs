// fix311-1798 — HB-775 addendum 5 (batch 3.1.1 group A):
// BoundedMap stored now/onEvict bare and called them as
// this.now()/this.onEvict(), so a method-style options
// object ran with the MAP as this — its clock/hook state
// accumulated on the map where the host could never read
// it, and a shared options object never saw it move.
// The callbacks are now bound to their options object.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { BoundedMap } from '../dist/esm/store/bounded-map.js'

test('fix1798: method-style now/onEvict run with the options object as this', () => {
	const options = {
		maxEntries: 2,
		ttlMs: 100_000,
		now() {
			this.t = (this.t ?? 0) + 100
			return this.t
		},
		onEvict() {
			this.ev = (this.ev ?? 0) + 1
		}
	}
	const map = new BoundedMap(options)
	map.set('a', 1)
	map.set('b', 2)
	map.set('c', 3)
	assert.equal(map.size, 2)
	assert.equal(options.ev, 1, 'the eviction hook state landed on the options object')
	assert.ok(options.t > 0, 'the clock state landed on the options object')
})

test('fix1798: one shared options object observes both maps', () => {
	const options = {
		maxEntries: 1,
		now() {
			this.t = (this.t ?? 0) + 1
			return this.t
		},
		onEvict() {
			this.ev = (this.ev ?? 0) + 1
		}
	}
	const first = new BoundedMap(options)
	const second = new BoundedMap(options)
	first.set('a', 1)
	first.set('b', 2)
	second.set('x', 1)
	second.set('y', 2)
	assert.equal(options.ev, 2, 'both maps notified the shared options object')
})

test('fix1798 control: closure callbacks still work', () => {
	let t = 0
	const evicted = []
	const map = new BoundedMap({
		maxEntries: 2,
		ttlMs: 100_000,
		now: () => {
			t += 100
			return t
		},
		onEvict: (key) => evicted.push(key)
	})
	map.set('a', 1)
	map.set('b', 2)
	map.set('c', 3)
	assert.deepEqual(evicted, ['a'])
	assert.ok(t > 0)
})
