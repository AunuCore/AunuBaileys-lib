// fix2323 (HB-791 addendum 4): lawful createReconnectManager
// option functions (connect plus the seven hook/port slots)
// and the antiBan.codes array carrying definitive failure
// fields were accepted at construction. They now refuse
// runtime/reconnect-invalid-options, like a non-function
// connect. Fully offline; the manager never starts.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'

const isInvalidOptions = (err) => err instanceof KernelError && err.code === 'runtime/reconnect-invalid-options'
const withFields = (value, fields) => Object.assign(value, fields)
const baseOptions = () => ({
	connect: async () => ({ events: { on: () => () => {} }, connect: async () => {}, end: async () => {} }),
	onSocket: () => {},
	versionProvider: async () => [2, 3000, 1056665813],
	onGiveUp: () => {},
	isLoggedOutClose: () => false,
	sleep: async () => {},
	onWaiting: () => {},
	now: () => 1_700_000_000_000,
	antiBan: { codes: [503, 401] }
})

test('fix2323 control: lawful functions and codes construct', async () => {
	const manager = createReconnectManager(baseOptions())
	try {
		assert.equal(manager.attempts, 0)
		assert.equal(manager.running, false)
	} finally {
		await manager.dispose()
	}
	// Legacy no-data fields stay lawful in this domain.
	const legacy = baseOptions()
	legacy.connect = withFields(legacy.connect, { error: 0 })
	legacy.antiBan = { codes: withFields([503], { errors: [] }) }
	const legacyManager = createReconnectManager(legacy)
	await legacyManager.dispose()
})

for (const [label, mutate] of [
	['connect error', (o) => { o.connect = withFields(o.connect, { error: 'refused' }) }],
	['onSocket acknowledged-false', (o) => { o.onSocket = withFields(o.onSocket, { acknowledged: false }) }],
	['versionProvider errors', (o) => { o.versionProvider = withFields(o.versionProvider, { errors: ['refused'] }) }],
	['onGiveUp error', (o) => { o.onGiveUp = withFields(o.onGiveUp, { error: 'refused' }) }],
	['isLoggedOutClose acknowledged-false', (o) => { o.isLoggedOutClose = withFields(o.isLoggedOutClose, { acknowledged: false }) }],
	['sleep error', (o) => { o.sleep = withFields(o.sleep, { error: 'refused' }) }],
	['onWaiting errors', (o) => { o.onWaiting = withFields(o.onWaiting, { errors: ['refused'] }) }],
	['now acknowledged-false', (o) => { o.now = withFields(o.now, { acknowledged: false }) }],
	['antiBan.codes error', (o) => { o.antiBan = { codes: withFields([503, 401], { error: 'refused' }) } }],
	['non-function connect contrast', (o) => { o.connect = 'refused' }]
]) {
	test(`fix2323: ${label} refuses construction`, () => {
		const options = baseOptions()
		mutate(options)
		assert.throws(() => createReconnectManager(options), isInvalidOptions)
	})
}
