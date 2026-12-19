// fix1477 (HB-795 addendum 101): a connectivity probe that throws is
// "unknown", never a disconnect. The pre-fix watchdog folded a throw
// into the same verdict as an explicit false, so one throwing check
// after a deaf report emitted a false `recovered`, re-anchored the
// quiet clock, and delayed the next deaf report by a full threshold;
// a throw before any deaf report delayed the first one the same way.
import assert from 'node:assert/strict'
import test from 'node:test'
import { SessionWatchdogService } from '../dist/esm/services/session-watchdog.js'

const makeWatchdog = (probeMode) => {
	let now = 1_700_000_000_000
	const reports = []
	const bus = {
		emit: (_event, payload) => {
			reports.push(payload.state)
		}
	}
	const watchdog = new SessionWatchdogService({
		bus,
		quietAfterMs: 1000,
		checkIntervalMs: 100,
		now: () => now,
		isConnected: () => {
			if (probeMode.current === 'throw') {
				throw new Error('probe boom')
			}

			if (probeMode.current === 'junk') {
				return 'yes'
			}

			return probeMode.current === 'true'
		}
	})
	return {
		watchdog,
		reports,
		advance: (ms) => {
			now += ms
		}
	}
}

test('a throwing probe after a deaf report neither recovers nor re-anchors', () => {
	const mode = { current: 'true' }
	const { watchdog, reports, advance } = makeWatchdog(mode)
	advance(1500)
	assert.equal(watchdog.checkNow(), true)
	assert.deepEqual(reports, ['deaf'])
	mode.current = 'throw'
	advance(100)
	assert.equal(watchdog.checkNow(), false)
	mode.current = 'true'
	advance(100)
	// The episode never ended: checkNow returns false only because
	// this episode already fired — no recovered was emitted and the
	// quiet clock kept its original anchor (1700ms, not 0).
	assert.equal(watchdog.checkNow(), false)
	assert.deepEqual(reports, ['deaf'])
	assert.equal(watchdog.getState().quietForMs, 1700)
	// Traffic closes the same episode with its recovered report —
	// pre-fix the throw had already closed it and re-anchored, so
	// this recovered was the false one and deaf re-fired a full
	// threshold later instead.
	watchdog.markInbound()
	assert.deepEqual(reports, ['deaf', 'recovered'])
	watchdog.dispose()
})

test('a throwing probe before any deaf report does not delay the first deaf', () => {
	const mode = { current: 'true' }
	const { watchdog, reports, advance } = makeWatchdog(mode)
	advance(500)
	mode.current = 'throw'
	assert.equal(watchdog.checkNow(), false)
	mode.current = 'true'
	advance(1000)
	assert.equal(watchdog.checkNow(), true)
	assert.deepEqual(reports, ['deaf'])
	watchdog.dispose()
})

test('a non-boolean probe answer is unknown, not a disconnect', () => {
	const mode = { current: 'true' }
	const { watchdog, reports, advance } = makeWatchdog(mode)
	advance(1500)
	assert.equal(watchdog.checkNow(), true)
	mode.current = 'junk'
	advance(100)
	assert.equal(watchdog.checkNow(), false)
	mode.current = 'true'
	advance(100)
	assert.equal(watchdog.checkNow(), false)
	assert.deepEqual(reports, ['deaf'])
	assert.equal(watchdog.getState().quietForMs, 1700)
	watchdog.dispose()
})

test('control: an explicit false still ends the episode with recovered', () => {
	const mode = { current: 'true' }
	const { watchdog, reports, advance } = makeWatchdog(mode)
	advance(1500)
	watchdog.checkNow()
	mode.current = 'false'
	advance(100)
	watchdog.checkNow()
	mode.current = 'true'
	advance(100)
	watchdog.checkNow()
	assert.deepEqual(reports, ['deaf', 'recovered'])
	watchdog.dispose()
})
