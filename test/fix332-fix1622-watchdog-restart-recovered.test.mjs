// fix332-fix1622 — batch 3.0.32 item 54 (HB-795 addendum 115,
// run-3073): the watchdog's invalid/future-stamp restart branch
// cleared firedForEpisode silently — a deaf episode replaced by
// the restart never published 'recovered', so the host that
// acted on the deaf report was never told it ended. The
// reconnect branch already closed its episode with the report
// (HB-1004 addendum 328); the restart branch now does too.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SessionWatchdogService } from '../dist/esm/services/session-watchdog.js'

const EPISODE_KEY = Symbol.for('aunucore.watchdog-episode.v1')

const makeBus = () => {
	const events = []
	return {
		events,
		emit: (name, payload) => {
			events.push({ name, payload })
		}
	}
}
const states = (bus) => bus.events.filter((e) => e.name === 'session.watchdog').map((e) => e.payload.state)

test('fix1622: a restart over a fired episode publishes recovered', () => {
	const bus = makeBus()
	let now = 1_700_000_000_000
	const first = new SessionWatchdogService({ bus, quietAfterMs: 1000, checkIntervalMs: 100, now: () => now })
	const second = new SessionWatchdogService({ bus, quietAfterMs: 1000, checkIntervalMs: 100, now: () => now })
	try {
		now += 2000
		assert.equal(first.checkNow(), true, 'the episode fires deaf')
		assert.deepEqual(states(bus), ['deaf'])

		// A sibling on an ahead clock stamps the shared
		// episode in this reader's future: the lagging
		// reader takes the restart branch.
		bus[EPISODE_KEY].lastInboundAt = now + 100_000
		assert.equal(second.checkNow(), false, 'the restart itself reports no deaf')
		assert.deepEqual(states(bus), ['deaf', 'recovered'], 'the replaced episode is closed with recovered')
	} finally {
		first.dispose()
		second.dispose()
	}
})

test('fix1622: a restart over an unfired episode publishes nothing', () => {
	const bus = makeBus()
	let now = 1_700_000_000_000
	const watchdog = new SessionWatchdogService({ bus, quietAfterMs: 1000, checkIntervalMs: 100, now: () => now })
	try {
		bus[EPISODE_KEY].lastInboundAt = now + 100_000
		assert.equal(watchdog.checkNow(), false)
		assert.deepEqual(states(bus), [], 'no episode was fired, so no recovered is owed')
		now += 2000
		assert.equal(watchdog.checkNow(), true, 'the restarted episode still reports deaf when quiet')
	} finally {
		watchdog.dispose()
	}
})

test('fix1622 control: markInbound still closes a fired episode with recovered', () => {
	const bus = makeBus()
	let now = 1_700_000_000_000
	const watchdog = new SessionWatchdogService({ bus, quietAfterMs: 1000, checkIntervalMs: 100, now: () => now })
	try {
		now += 2000
		assert.equal(watchdog.checkNow(), true)
		watchdog.markInbound()
		assert.deepEqual(states(bus), ['deaf', 'recovered'])
	} finally {
		watchdog.dispose()
	}
})
