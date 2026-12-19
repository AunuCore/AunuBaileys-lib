// fix1514 — HB-1050 addendum 9: BlackBoxRecorder.store
// mutated the ring (evict, push, sequence) before
// reading the host clock, so a reentrant clock broke
// the entry bound, a dispose inside the clock left an
// entry recorded after disposal, and a throwing clock
// propagated raw over half-updated stats. The clock is
// now read before any mutation and the disposed latch
// re-judged after it.

import assert from 'node:assert/strict'
import test from 'node:test'

import { BlackBoxRecorder } from '../dist/esm/diagnostics/blackbox.js'

test('dispose inside the clock records nothing', () => {
	let calls = 0
	const rec = new BlackBoxRecorder({
		maxEntries: 2,
		now: () => {
			calls += 1
			if (calls === 3) rec.dispose()
			return 1000
		}
	})
	rec.record('generic', 'a', { x: 1 })
	rec.record('generic', 'b', { x: 1 })
	const ret = rec.record('generic', 'c', { x: 1 })
	assert.equal(ret, undefined)
	// dispose() emptied the ring; the refused record
	// added nothing back.
	assert.equal(rec.size, 0)
	assert.equal(rec.stats().dropped, 1)
})

test('record inside the clock keeps the entry bound', () => {
	let armed = false
	const rec = new BlackBoxRecorder({
		maxEntries: 2,
		now: () => {
			if (armed) {
				armed = false
				rec.record('generic', 'inner', { x: 1 })
			}

			return 1000
		}
	})
	rec.record('generic', 'a', { x: 1 })
	rec.record('generic', 'b', { x: 1 })
	armed = true
	rec.record('generic', 'outer', { x: 1 })
	assert.equal(rec.size <= 2, true)
	const seqs = rec.entries().map((e) => e.seq)
	assert.deepEqual(seqs, [...seqs].sort((x, y) => x - y))
})

test('throwing clock refuses structured with stats untouched', () => {
	const boom = new Error('clock boom')
	let calls = 0
	const rec = new BlackBoxRecorder({
		maxEntries: 1,
		now: () => {
			calls += 1
			if (calls === 2) throw boom
			return 1000
		}
	})
	rec.record('generic', 'a', { x: 1 })
	const before = rec.stats()
	assert.throws(() => rec.record('generic', 'b', { x: 1 }), (err) => err?.code === 'diagnostics/clock-failed')
	assert.deepEqual(rec.stats(), before)
	assert.equal(rec.size, 1)
})

test('control: post-dispose record drops quietly', () => {
	const rec = new BlackBoxRecorder({ maxEntries: 4, now: () => 1000 })
	rec.record('generic', 'a', { x: 1 })
	rec.dispose()
	assert.equal(rec.record('generic', 'b', { x: 1 }), undefined)
	assert.equal(rec.size, 0)
})
