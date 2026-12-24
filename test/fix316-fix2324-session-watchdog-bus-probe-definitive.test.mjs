// fix2324 (HB-795 addendum 156): a lawful SessionWatchdog
// bus, its emit function, or the isConnected/isHealthy/now
// probes carrying definitive failure fields were accepted at
// construction. They now refuse service/invalid-request, like
// a bus without an emit function. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { SessionWatchdogService } from '../dist/esm/services/session-watchdog.js'

const isInvalidRequest = (err) => err instanceof KernelError && err.code === 'service/invalid-request'
const withFields = (value, fields) => Object.assign(value, fields)
const baseOptions = () => ({
	bus: { emit: () => {} },
	isConnected: () => true,
	isHealthy: () => true,
	now: () => 1_700_000_000_000
})

test('fix2324 control: a lawful bus and probes construct', () => {
	const watchdog = new SessionWatchdogService(baseOptions())
	try {
		assert.equal(watchdog.checkNow(), false)
	} finally {
		watchdog.dispose()
	}
	// Legacy no-data fields stay lawful in this domain.
	const legacy = baseOptions()
	legacy.bus = withFields(legacy.bus, { error: 0 })
	legacy.now = withFields(legacy.now, { errors: [] })
	const legacyWatchdog = new SessionWatchdogService(legacy)
	legacyWatchdog.dispose()
})

for (const [label, mutate] of [
	['bus error', (o) => { o.bus = withFields(o.bus, { error: 'refused' }) }],
	['bus.emit acknowledged-false', (o) => { o.bus = { emit: withFields(() => {}, { acknowledged: false }) } }],
	['isConnected errors', (o) => { o.isConnected = withFields(o.isConnected, { errors: ['refused'] }) }],
	['isHealthy error', (o) => { o.isHealthy = withFields(o.isHealthy, { error: 'refused' }) }],
	['now acknowledged-false', (o) => { o.now = withFields(o.now, { acknowledged: false }) }],
	['bus without emit contrast', (o) => { o.bus = { error: 'refused' } }]
]) {
	test(`fix2324: ${label} refuses construction`, () => {
		const options = baseOptions()
		mutate(options)
		assert.throws(() => new SessionWatchdogService(options), isInvalidRequest)
	})
}
