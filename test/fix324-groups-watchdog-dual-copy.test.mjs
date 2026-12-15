// fix324-groups-watchdog-dual-copy.test.mjs — batch
// 3.0.24 item 146 (HB-795 addendum 52): the watchdog's
// shared quiet episode lived in a per-module-copy WeakMap,
// so the dual ESM+CJS copies of the module each kept their
// own episode over one bus and one deaf episode reported
// twice. The episode now rides the bus instance under a
// global-registry symbol. The trial loads both copies
// over one bus; it fails without the fix.

import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'

import { SessionWatchdogService as EsmWatchdog } from '../dist/esm/services/session-watchdog.js'

const require = createRequire(import.meta.url)
const { SessionWatchdogService: CjsWatchdog } = require('../dist/cjs/services/session-watchdog.js')

test('item 146: ESM and CJS watchdogs over one bus report one deaf episode once', () => {
	const reports = []
	const bus = {
		emit(event, payload) {
			reports.push({ event, payload })
		}
	}
	let now = 1700000000000
	const options = { bus, quietAfterMs: 1000, now: () => now }
	const esm = new EsmWatchdog(options)
	const cjs = new CjsWatchdog(options)
	now += 5000
	assert.equal(esm.checkNow(), true, 'the first copy reports the episode')
	assert.equal(cjs.checkNow(), false, 'the second copy sees the shared fired episode')
	const deaf = reports.filter((report) => report.payload.state === 'deaf')
	assert.equal(deaf.length, 1, 'one episode, one report across both module copies')

	cjs.markInbound()
	const recovered = reports.filter((report) => report.payload.state === 'recovered')
	assert.equal(recovered.length, 1, 'one recovered report closes the shared episode')
	now += 5000
	assert.equal(cjs.checkNow(), true, 'the re-armed episode reports again')
	assert.equal(esm.checkNow(), false)
	assert.equal(reports.filter((report) => report.payload.state === 'deaf').length, 2)
	esm.dispose()
	cjs.dispose()
})

test('item 146 control: separate buses keep separate episodes', () => {
	const makeBus = () => {
		const reports = []
		return { reports, emit: (event, payload) => reports.push(payload) }
	}
	const busA = makeBus()
	const busB = makeBus()
	let now = 1700000000000
	const a = new EsmWatchdog({ bus: busA, quietAfterMs: 1000, now: () => now })
	const b = new CjsWatchdog({ bus: busB, quietAfterMs: 1000, now: () => now })
	now += 5000
	assert.equal(a.checkNow(), true)
	assert.equal(b.checkNow(), true, 'a different bus is a different session episode')
	a.dispose()
	b.dispose()
})
