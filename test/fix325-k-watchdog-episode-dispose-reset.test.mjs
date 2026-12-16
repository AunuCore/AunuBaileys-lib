// fix325-k-watchdog-episode-dispose-reset.test.mjs —
// Batch 3.0.25 group K, item 257 (HB-795 addendum 55):
// the shared watchdog episode outlived its last owner —
// a watchdog created later over the same long-lived bus
// inherited the stale clock and reported deaf instantly
// for a session it had only just begun watching. Owners
// are now refcounted; the last dispose retires the
// episode while live siblings keep sharing it (addendum
// 24). Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { SessionWatchdogService } from '../dist/esm/services/session-watchdog.js'

const HOUR = 3_600_000

test('a watchdog created after the last owner disposed starts a fresh episode', () => {
	let now = 1_700_000_000_000
	const bus = new TypedBus()
	const emitted = []
	bus.on('session.watchdog', (payload) => emitted.push(payload))
	const w1 = new SessionWatchdogService({ bus, now: () => now, quietAfterMs: 60_000 })
	w1.dispose()
	now += HOUR
	const w2 = new SessionWatchdogService({ bus, now: () => now, quietAfterMs: 60_000 })
	assert.equal(w2.checkNow(), false)
	assert.deepEqual(emitted, [])
	assert.equal(w2.getState().quietForMs, 0)
	w2.dispose()
})

test('control: a fresh bus never reported deaf at construction either', () => {
	let now = 1_700_000_000_000
	const bus = new TypedBus()
	const w = new SessionWatchdogService({ bus, now: () => now, quietAfterMs: 60_000 })
	now += 30_000
	assert.equal(w.checkNow(), false)
	w.dispose()
})

test('live siblings still share one episode (addendum 24 intact)', () => {
	let now = 1_700_000_000_000
	const bus = new TypedBus()
	const emitted = []
	bus.on('session.watchdog', (payload) => emitted.push(payload))
	const w1 = new SessionWatchdogService({ bus, now: () => now, quietAfterMs: 60_000 })
	now += 30_000
	const w2 = new SessionWatchdogService({ bus, now: () => now, quietAfterMs: 60_000 })
	// w2 joined w1's episode: its clock started at w1's construction.
	assert.equal(w2.getState().quietForMs, 30_000)
	now += 31_000
	assert.equal(w1.checkNow(), true)
	assert.equal(w2.checkNow(), false)
	assert.equal(emitted.length, 1)
	w1.dispose()
	w2.dispose()
})

test('disposing one sibling does not retire the episode under the other', () => {
	let now = 1_700_000_000_000
	const bus = new TypedBus()
	const emitted = []
	bus.on('session.watchdog', (payload) => emitted.push(payload))
	const w1 = new SessionWatchdogService({ bus, now: () => now, quietAfterMs: 60_000 })
	const w2 = new SessionWatchdogService({ bus, now: () => now, quietAfterMs: 60_000 })
	w1.dispose()
	now += 61_000
	// The shared episode still runs from construction: w2 reports.
	assert.equal(w2.checkNow(), true)
	assert.equal(emitted.length, 1)
	w2.dispose()
	// Now the last owner is gone: a third watchdog starts fresh.
	now += HOUR
	const w3 = new SessionWatchdogService({ bus, now: () => now, quietAfterMs: 60_000 })
	assert.equal(w3.checkNow(), false)
	assert.equal(emitted.length, 1)
	w3.dispose()
})

test('a repeated dispose does not retire a live sibling episode', () => {
	let now = 1_700_000_000_000
	const bus = new TypedBus()
	const w1 = new SessionWatchdogService({ bus, now: () => now, quietAfterMs: 60_000 })
	const w2 = new SessionWatchdogService({ bus, now: () => now, quietAfterMs: 60_000 })
	w1.dispose()
	w1.dispose()
	now += 61_000
	assert.equal(w2.checkNow(), true)
	w2.dispose()
})

test('a retired episode also clears a fired flag for the next watchdog', () => {
	let now = 1_700_000_000_000
	const bus = new TypedBus()
	const emitted = []
	bus.on('session.watchdog', (payload) => emitted.push(payload))
	const w1 = new SessionWatchdogService({ bus, now: () => now, quietAfterMs: 60_000 })
	now += 61_000
	assert.equal(w1.checkNow(), true)
	w1.dispose()
	now += HOUR
	const w2 = new SessionWatchdogService({ bus, now: () => now, quietAfterMs: 60_000 })
	assert.equal(w2.getState().firedForEpisode, false)
	now += 61_000
	assert.equal(w2.checkNow(), true)
	assert.equal(emitted.length, 2)
	w2.dispose()
})
