// fix327-c7-watchdog.test.mjs — batch 3.0.27 cluster C7
// items 56 (HB-1004 addendum 328) and 57 (HB-1004
// addendum 329).
//
// Item 56: a deaf episode followed by a disconnect and a
// reconnect never published 'recovered' — the reconnect
// re-anchor cleared the fired flag silently, so the host
// that acted on the deaf report was never told the episode
// ended. The re-anchor now closes a fired episode with
// the recovered report.
// Item 57: inbound traffic stamped during a wall-clock
// rollback, followed by the clock correcting forward,
// manufactured a false deaf report — the quiet span
// credited the whole rollback delta. The watchdog clock
// is now monotonicized: a rollback freezes the episode
// clock at its high-water mark (advancing with new-domain
// elapsed time) instead of letting stamps move backwards.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { SessionWatchdogService } from '../dist/esm/services/session-watchdog.js'

const makeWatchdog = (reports, clock) => {
	const bus = new TypedBus()
	bus.on('session.watchdog', (payload) => reports.push(payload.state))
	const watchdog = new SessionWatchdogService({
		bus,
		quietAfterMs: 1000,
		checkIntervalMs: 100,
		isConnected: () => clock.connected,
		now: () => clock.now
	})
	return { bus, watchdog }
}

test('HB-1004 add.328: deaf episode closed by reconnect publishes recovered', () => {
	const reports = []
	const clock = { now: 1_700_000_000_000, connected: true }
	const { bus, watchdog } = makeWatchdog(reports, clock)
	try {
		watchdog.markInbound()
		clock.now += 1001
		assert.equal(watchdog.checkNow(), true, 'the quiet window fires deaf')
		assert.deepEqual(reports, ['deaf'])
		// Outage, then reconnect: the episode the host was
		// told about ends here and must say so.
		clock.connected = false
		assert.equal(watchdog.checkNow(), false)
		clock.connected = true
		assert.equal(watchdog.checkNow(), false, 'the reconnect check itself fires no deaf')
		assert.deepEqual(reports, ['deaf', 'recovered'], 'the reconnect closes the fired episode with recovered')
		// Later traffic does not publish a second recovered
		// for the same episode.
		watchdog.markInbound()
		assert.deepEqual(reports, ['deaf', 'recovered'])
		// The reconnect opened a new episode: a full quiet
		// window spent connected fires deaf again.
		clock.now += 1001
		assert.equal(watchdog.checkNow(), true)
		assert.deepEqual(reports, ['deaf', 'recovered', 'deaf'])
	} finally {
		watchdog.dispose()
		bus.dispose()
	}
})

test('HB-1004 add.328 control: traffic after deaf still publishes recovered', () => {
	const reports = []
	const clock = { now: 1_700_000_000_000, connected: true }
	const { bus, watchdog } = makeWatchdog(reports, clock)
	try {
		watchdog.markInbound()
		clock.now += 1001
		assert.equal(watchdog.checkNow(), true)
		watchdog.markInbound()
		assert.deepEqual(reports, ['deaf', 'recovered'])
	} finally {
		watchdog.dispose()
		bus.dispose()
	}
})

test('HB-1004 add.329: rollback stamp plus forward correction fires no false deaf', () => {
	const reports = []
	const clock = { now: 1_700_000_000_000, connected: true }
	const { bus, watchdog } = makeWatchdog(reports, clock)
	try {
		watchdog.markInbound()
		// The wall clock rolls back 50 s; traffic arrives and
		// is stamped during the rollback.
		clock.now -= 50_000
		watchdog.markInbound()
		// The clock corrects forward again. Only ~500 ms of
		// real time passed since the traffic — no deaf.
		clock.now += 50_500
		assert.equal(watchdog.checkNow(), false, 'the correction must not credit the rollback delta as quiet time')
		assert.deepEqual(reports, [])
	} finally {
		watchdog.dispose()
		bus.dispose()
	}
})

test('HB-1004 add.329 control: genuine quiet still fires deaf', () => {
	const reports = []
	const clock = { now: 1_700_000_000_000, connected: true }
	const { bus, watchdog } = makeWatchdog(reports, clock)
	try {
		watchdog.markInbound()
		clock.now += 1001
		assert.equal(watchdog.checkNow(), true)
		assert.deepEqual(reports, ['deaf'])
	} finally {
		watchdog.dispose()
		bus.dispose()
	}
})

test('HB-1004 add.329: a sustained rollback still measures real quiet time', () => {
	const reports = []
	const clock = { now: 1_700_000_000_000, connected: true }
	const { bus, watchdog } = makeWatchdog(reports, clock)
	try {
		watchdog.markInbound()
		// Permanent rollback: the clock stays 50 s behind but
		// keeps advancing. Real quiet time must still accrue.
		clock.now -= 50_000
		assert.equal(watchdog.checkNow(), false, 'the rollback instant itself is not quiet time')
		clock.now += 1001
		assert.equal(watchdog.checkNow(), true, 'a full quiet window in the new domain fires deaf')
		assert.deepEqual(reports, ['deaf'])
	} finally {
		watchdog.dispose()
		bus.dispose()
	}
})
