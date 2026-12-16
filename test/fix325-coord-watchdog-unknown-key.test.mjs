// Fix 3.0.25 coordinator regression test — HB-729 addendum
// 19, item 41 watchdog slice: an unknown SessionWatchdogService
// option key (the ledger probe's `isConncted` typo) was silently
// dropped, so the probe fell back to the permissive default and
// the watchdog reported deaf on no evidence. Unknown keys now
// take the structured refusal. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { SessionWatchdogService } from '../dist/esm/services/session-watchdog.js'

test('HB-729 add. 19 (item 41 slice): a typo probe key is refused instead of silently dropped', () => {
	const bus = new TypedBus()
	assert.throws(
		() => new SessionWatchdogService({ bus, isConncted: () => false }),
		(err) => err?.code === 'service/invalid-request',
		'the typo key takes the structured refusal'
	)
})

test('HB-729 add. 19 (item 41 slice): an unknown numeric key is refused', () => {
	const bus = new TypedBus()
	assert.throws(
		() => new SessionWatchdogService({ bus, quietAfterMS: 1000 }),
		(err) => err?.code === 'service/invalid-request'
	)
})

test('HB-729 add. 19 (item 41 slice) control: the recorded keys construct and the probe governs', () => {
	let now = 1_700_000_000_000
	const bus = new TypedBus()
	const emitted = []
	bus.on('session.watchdog', (payload) => emitted.push(payload))
	const watchdog = new SessionWatchdogService({
		bus,
		now: () => now,
		quietAfterMs: 60_000,
		checkIntervalMs: 30_000,
		isConnected: () => false,
		isHealthy: () => true
	})
	now += 120_000
	assert.equal(watchdog.checkNow(), false, 'a disconnected session is never reported deaf')
	assert.deepEqual(emitted, [])
	watchdog.dispose()
})
