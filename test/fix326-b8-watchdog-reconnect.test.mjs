// fix326-b8-watchdog-reconnect.test.mjs — HB-795 addendum 61
// (batch 3.0.26 item 54): the session watchdog charged offline
// time as quiet time — after an outage longer than quietAfterMs
// the first check following reconnect reported the healthy,
// just-reconnected session deaf. A disconnected→connected
// transition now re-anchors the quiet stamp, so the session
// gets a full quiet window from the reconnect. Fails when the
// fix is neutralized (toggle-verified).

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { SessionWatchdogService } from '../dist/esm/services/session-watchdog.js'

test('HB-795 add.61: offline time is not charged as quiet time', () => {
	const bus = new TypedBus()
	const reports = []
	bus.on('session.watchdog', (payload) => reports.push(payload.state))
	let now = 1_700_000_000_000
	let connected = true
	const watchdog = new SessionWatchdogService({
		bus,
		quietAfterMs: 1000,
		checkIntervalMs: 100,
		isConnected: () => connected,
		now: () => now
	})
	watchdog.markInbound()
	// Outage: the session drops and stays offline far past the
	// quiet window. Checks during the outage report nothing.
	connected = false
	now += 60_000
	assert.equal(watchdog.checkNow(), false)
	// Reconnect: the first connected check must not fire deaf
	// on the strength of the offline hour.
	connected = true
	assert.equal(watchdog.checkNow(), false)
	assert.deepEqual(reports, [])
	// A full quiet window spent CONNECTED still fires deaf.
	now += 1001
	assert.equal(watchdog.checkNow(), true)
	assert.deepEqual(reports, ['deaf'])
	watchdog.dispose()
	bus.dispose()
})

test('HB-795 add.61 control: fresh inbound keeps the session non-deaf', () => {
	const bus = new TypedBus()
	const reports = []
	bus.on('session.watchdog', (payload) => reports.push(payload.state))
	let now = 1_700_000_000_000
	const watchdog = new SessionWatchdogService({
		bus,
		quietAfterMs: 1000,
		checkIntervalMs: 100,
		isConnected: () => true,
		now: () => now
	})
	now += 5000
	watchdog.markInbound()
	assert.equal(watchdog.checkNow(), false)
	assert.deepEqual(reports, [])
	watchdog.dispose()
	bus.dispose()
})
