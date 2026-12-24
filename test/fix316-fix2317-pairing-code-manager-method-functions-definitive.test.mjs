// fix2317 (HB-945 addendum 7): lawful PairingCodeManager
// method/timer functions (port query/sendNode, the seven host
// methods, now/setTimer/clearTimer) carrying definitive
// failure fields were accepted as the manager's foundation.
// They now refuse session/bad-pairing-code-options at
// construction, like the error-only port. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'

const isBadOptions = (err) => err instanceof KernelError && err.code === 'session/bad-pairing-code-options'
const withFields = (value, fields) => Object.assign(value, fields)
const baseOptions = () => ({
	port: {
		query: async () => ({ tag: 'iq', attrs: {}, content: [] }),
		sendNode: () => {}
	},
	host: {
		getCreds: () => undefined,
		setCreds: () => {},
		saveCreds: async () => {},
		isRegistered: () => false,
		onCredsRestored: () => {},
		onCodeIssuing: () => {},
		onCodeIssuanceRefused: () => {}
	},
	now: () => 1_700_000_000_000,
	setTimer: () => 0,
	clearTimer: () => {}
})

test('fix2317 control: lawful method/timer functions construct', async () => {
	const manager = new PairingCodeManager(baseOptions())
	assert.equal(manager.hasPendingPairing, false)
	await manager.dispose()
	// Legacy no-data fields stay lawful in the session domain.
	const legacy = baseOptions()
	legacy.port.query = withFields(legacy.port.query, { error: 0 })
	legacy.host.getCreds = withFields(legacy.host.getCreds, { errors: [] })
	legacy.now = withFields(legacy.now, { error: '' })
	const legacyManager = new PairingCodeManager(legacy)
	await legacyManager.dispose()
})

for (const [label, mutate] of [
	['port.query error', (o) => { o.port.query = withFields(o.port.query, { error: 'refused' }) }],
	['port.sendNode acknowledged-false', (o) => { o.port.sendNode = withFields(o.port.sendNode, { acknowledged: false }) }],
	['host.getCreds errors', (o) => { o.host.getCreds = withFields(o.host.getCreds, { errors: ['refused'] }) }],
	['host.setCreds error', (o) => { o.host.setCreds = withFields(o.host.setCreds, { error: 'refused' }) }],
	['host.saveCreds acknowledged-false', (o) => { o.host.saveCreds = withFields(o.host.saveCreds, { acknowledged: false }) }],
	['host.isRegistered error', (o) => { o.host.isRegistered = withFields(o.host.isRegistered, { error: 'refused' }) }],
	['host.onCredsRestored errors', (o) => { o.host.onCredsRestored = withFields(o.host.onCredsRestored, { errors: ['refused'] }) }],
	['host.onCodeIssuing error', (o) => { o.host.onCodeIssuing = withFields(o.host.onCodeIssuing, { error: 'refused' }) }],
	['host.onCodeIssuanceRefused acknowledged-false', (o) => { o.host.onCodeIssuanceRefused = withFields(o.host.onCodeIssuanceRefused, { acknowledged: false }) }],
	['now error', (o) => { o.now = withFields(o.now, { error: 'refused' }) }],
	['setTimer errors', (o) => { o.setTimer = withFields(o.setTimer, { errors: ['refused'] }) }],
	['clearTimer acknowledged-false', (o) => { o.clearTimer = withFields(o.clearTimer, { acknowledged: false }) }],
	['error-only port contrast', (o) => { o.port = { error: 'refused' } }]
]) {
	test(`fix2317: ${label} refuses construction`, () => {
		const options = baseOptions()
		mutate(options)
		assert.throws(() => new PairingCodeManager(options), isBadOptions)
	})
}
