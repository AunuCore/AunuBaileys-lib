// fix327-c5-boundedmap.test.mjs — batch 3.0.27 cluster
// C5-recv, HB-759 add.7 (fix1102): the rescue-hop
// judgement rested on value identity, which primitive
// values cannot prove — a genuine reuse of an evicted
// key carrying the same primitive (true, a counter) was
// misjudged a rescue hop and the victim it displaced was
// never notified, so mirror-tier consumers (dedup,
// retry counts) lost the victim silently.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { BoundedMap } from '../dist/esm/store/bounded-map.js'

const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('HB-759 add.7: genuine reuse with the same primitive still notifies the victim', () => {
	const notified = []
	const map = new BoundedMap({ maxEntries: 3, onEvict: (key) => notified.push(key) })
	map.set('a', 1)
	map.set('b', 2)
	map.set('c', 3)
	map.set('d', 4)
	assert.deepEqual(notified, ['a'])
	// 'a' was evicted and its key freed; the owner re-uses
	// it with the same primitive value — a fresh entry,
	// not the hook rescuing the evicted one, so the
	// victim 'b' must be notified.
	map.set('a', 1)
	assert.deepEqual(notified, ['a', 'b'], 'the reuse victim is notified, not suppressed')
})

test('HB-759 add.7: a true-valued reuse (the dedup shape) still notifies the victim', () => {
	const notified = []
	const map = new BoundedMap({ maxEntries: 2, onEvict: (key) => notified.push(key) })
	map.set('x', true)
	map.set('y', true)
	map.set('z', true)
	assert.deepEqual(notified, ['x'])
	map.set('x', true)
	assert.deepEqual(notified, ['x', 'y'])
})

test('HB-759 add.7 control: a deferred hook rescue of a primitive stays suppressed', async () => {
	const notified = []
	const map = new BoundedMap({
		maxEntries: 3,
		onEvict: (key, value) => {
			notified.push(key)
			// Deferred rescue: the hook writes the evicted
			// entry itself back on a microtask — the
			// ping-pong the sticky suppression exists to
			// break (HB-759 addendum 2).
			queueMicrotask(() => map.set(key, value))
		}
	})
	map.set('a', 1)
	map.set('b', 2)
	map.set('c', 3)
	map.set('d', 4)
	await tick(50)
	assert.deepEqual(notified, ['a'], 'the rescue hop eviction is not notified back')
	assert.equal(map.get('a'), 1, 'the rescued entry is back')
	// A genuinely fresh insert afterwards is a new event.
	map.set('e', 5)
	await tick(50)
	assert.ok(notified.includes('c'), 'a fresh insert after the rescue notifies normally')
})

test('HB-759 add.7 control: object-identity rescue and fresh-object reuse keep add.3 verdicts', () => {
	const notified = []
	const map = new BoundedMap({ maxEntries: 2, onEvict: (key) => notified.push(key) })
	const first = { n: 1 }
	map.set('a', first)
	map.set('b', { n: 2 })
	map.set('c', { n: 3 })
	assert.deepEqual(notified, ['a'])
	// A fresh object under the freed key is genuine reuse.
	map.set('a', { n: 1 })
	assert.deepEqual(notified, ['a', 'b'])
})
