// fix329-fix1340 — HB-1053 addendum 25: the watchdog
// episode clock credited a forward wall correction
// in full whenever it landed below the high-water
// mark — the correction step (59,999 ms of restored
// domain, 1,000 ms of real time) counted as 59,999
// ms of quiet and fired a false deaf verdict. A
// correction step now credits only the real time
// that passed; genuine accrual and sustained
// rollback still measure real time.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SessionWatchdogService } from '../dist/esm/services/session-watchdog.js'

const makeWatchdog = (clock) => {
	const reports = []
	const bus = { emit: (event, payload) => { reports.push(payload.state) } }
	const wd = new SessionWatchdogService({ bus, quietAfterMs: 5_000, checkIntervalMs: 1_000, now: () => clock.t })
	return { wd, reports }
}

test('HB-1053 add. 25: a correction landing below the high-water mark does not fire deaf', () => {
	const clock = { t: 100_000 }
	const { wd, reports } = makeWatchdog(clock)
	try {
		clock.t = 40_000
		assert.equal(wd.checkNow(), false, 'the rollback itself does not fire')
		clock.t = 41_000
		assert.equal(wd.checkNow(), false, 'one second of rollback-domain time does not fire')
		clock.t = 99_999
		assert.equal(wd.checkNow(), false, 'the correction step is not quiet time')
		assert.ok(!reports.includes('deaf'), 'no deaf report was emitted')
	} finally {
		wd.dispose()
	}
})

test('HB-1053 add. 25: a correction past the high-water mark also credits only real time', () => {
	const clock = { t: 100_000 }
	const { wd } = makeWatchdog(clock)
	try {
		clock.t = 40_000
		wd.checkNow()
		clock.t = 41_000
		wd.checkNow()
		clock.t = 100_001
		assert.equal(wd.checkNow(), false, 'past the mark the restoration step is still not quiet time')
		clock.t = 105_002
		assert.equal(wd.checkNow(), true, 'once five real seconds of quiet accumulate it fires')
	} finally {
		wd.dispose()
	}
})

test('HB-1053 add. 25: genuine quiet and sustained rollback still fire on real time', () => {
	const quietClock = { t: 100_000 }
	const quiet = makeWatchdog(quietClock)
	try {
		quietClock.t = 104_999
		assert.equal(quiet.wd.checkNow(), false)
		quietClock.t = 105_000
		assert.equal(quiet.wd.checkNow(), true, 'five seconds of genuine quiet fires')
	} finally {
		quiet.wd.dispose()
	}
	const rollbackClock = { t: 100_000 }
	const rollback = makeWatchdog(rollbackClock)
	try {
		rollbackClock.t = 40_000
		rollback.wd.checkNow()
		rollbackClock.t = 46_000
		assert.equal(rollback.wd.checkNow(), true, 'six seconds inside the rollback domain fires')
	} finally {
		rollback.wd.dispose()
	}
})
