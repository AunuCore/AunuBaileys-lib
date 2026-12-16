// fix325-coord10-watchdog-async-emit-retry.test.mjs —
// batch 3.0.25 COORD10 item 359 (HB-676 addendum 140).
//
// The watchdog marks an episode fired before emitting, and a
// synchronous emit throw un-marks it for retry (add. 30) —
// but an async emit rejection was only settled (add. 79),
// leaving the episode marked: the deaf/recovered report
// never arrived and was never retried. An async rejection
// now un-marks the episode under the same stamp guard.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SessionWatchdogService } from '../dist/esm/services/session-watchdog.js'

const tick = async () => {
	await new Promise((resolve) => setTimeout(resolve, 0))
	await new Promise((resolve) => setTimeout(resolve, 0))
}

const makeWatchdog = (emit) => {
	let now = 1_000_000
	const bus = { emit }
	const watchdog = new SessionWatchdogService({ bus, quietAfterMs: 1000, checkIntervalMs: 100, now: () => now })
	return { watchdog, advance: (ms) => { now += ms } }
}

test('item 359 / HB-676 add. 140: an async deaf rejection un-marks the episode for retry', async () => {
	let emitCalls = 0
	const reports = []
	const { watchdog, advance } = makeWatchdog((name, payload) => {
		emitCalls += 1
		if (emitCalls === 1) {
			return Promise.reject(new Error('bus down'))
		}

		reports.push(payload)
		return undefined
	})
	try {
		advance(2000)
		assert.equal(watchdog.checkNow(), true, 'the first check emits')
		await tick()
		assert.equal(watchdog.getState().firedForEpisode, false, 'the rejected emit un-marked the episode')
		assert.equal(watchdog.checkNow(), true, 'the next check retries the deaf report')
		assert.equal(emitCalls, 2)
		assert.equal(reports.length, 1)
		assert.equal(reports[0].state, 'deaf')
		assert.equal(watchdog.checkNow(), false, 'a delivered report is not repeated')
		assert.equal(emitCalls, 2)
	} finally {
		watchdog.dispose()
	}
})

test('item 359 / HB-676 add. 140: an async recovered rejection re-arms the episode for retry', async () => {
	let emitCalls = 0
	const reports = []
	const { watchdog, advance } = makeWatchdog((name, payload) => {
		emitCalls += 1
		if (payload.state === 'recovered' && emitCalls === 2) {
			return Promise.reject(new Error('bus down'))
		}

		reports.push(payload)
		return undefined
	})
	try {
		advance(2000)
		assert.equal(watchdog.checkNow(), true, 'the deaf report lands')
		watchdog.markInbound()
		await tick()
		assert.equal(watchdog.getState().firedForEpisode, true, 'the rejected recovered report re-armed the episode')
		watchdog.markInbound()
		assert.equal(reports.filter((report) => report.state === 'recovered').length, 1, 'the recovered report is retried and lands')
		assert.equal(watchdog.getState().firedForEpisode, false)
	} finally {
		watchdog.dispose()
	}
})

test('item 359 control: a healthy async emit still reports exactly once per episode', async () => {
	const reports = []
	const { watchdog, advance } = makeWatchdog((name, payload) => {
		reports.push(payload)
		return Promise.resolve()
	})
	try {
		advance(2000)
		assert.equal(watchdog.checkNow(), true)
		await tick()
		assert.equal(watchdog.checkNow(), false, 'no second deaf report for the same episode')
		watchdog.markInbound()
		await tick()
		assert.deepEqual(reports.map((report) => report.state), ['deaf', 'recovered'])
		watchdog.markInbound()
		await tick()
		assert.equal(reports.length, 2, 'no second recovered report')
	} finally {
		watchdog.dispose()
	}
})

test('item 359 control: inbound traffic after a rejected deaf emit closes the episode cleanly', async () => {
	let emitCalls = 0
	const reports = []
	const { watchdog, advance } = makeWatchdog((name, payload) => {
		emitCalls += 1
		if (emitCalls === 1) {
			return Promise.reject(new Error('bus down'))
		}

		reports.push(payload)
		return undefined
	})
	try {
		advance(2000)
		assert.equal(watchdog.checkNow(), true)
		// Traffic lands before the rejection settles: the
		// episode closes with its recovered report, and the
		// stale rejection must not resurrect a deaf retry.
		watchdog.markInbound()
		await tick()
		assert.equal(watchdog.checkNow(), false, 'fresh traffic means no deaf retry')
		assert.deepEqual(reports.map((report) => report.state), ['recovered'])
	} finally {
		watchdog.dispose()
	}
})
