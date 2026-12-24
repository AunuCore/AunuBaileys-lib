// fix2509 (HB-795 addendum 168): a lawful service record
// or start/dispose slot carrying a definitive refusal field
// registered and ran (faults=0, running=1) — only the
// lifecycle ack was judged (fix2142). Each layer now takes
// the config/invalid-service verdict an error-only service
// takes. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ServiceHost } from '../dist/esm/services/host.js'

const invalidService = (err) => err && err.code === 'config/invalid-service'
const lawfulService = () => ({ name: 'svc', start: () => {}, dispose: () => {} })

test('fix2509 control: a lawful service with empty error spellings registers and runs', async () => {
	const host = new ServiceHost()
	const service = lawfulService()
	service.error = 0
	service.start.errors = []
	service.dispose.acknowledged = true
	host.register(service)
	assert.deepEqual(await host.startAll(), [])
	assert.equal(host.runningCount, 1)
	assert.deepEqual(await host.disposeAll(), [])
	assert.equal(host.runningCount, 0)
})

test('fix2509: a definitive service record refuses registration', async () => {
	for (const extra of [{ error: 'refused' }, { acknowledged: false }, { errors: ['refused'] }]) {
		const host = new ServiceHost()
		assert.throws(() => host.register(Object.assign(lawfulService(), extra)), invalidService, JSON.stringify(extra))
		assert.deepEqual(await host.startAll(), [])
		assert.equal(host.runningCount, 0, 'nothing registered, nothing running')
	}
})

test('fix2509: a definitive start or dispose slot refuses registration', async () => {
	for (const extra of [{ error: 'refused' }, { acknowledged: false }, { errors: ['refused'] }]) {
		const startHost = new ServiceHost()
		const startService = lawfulService()
		Object.assign(startService.start, extra)
		assert.throws(() => startHost.register(startService), invalidService, JSON.stringify(extra))
		assert.equal(startHost.runningCount, 0)

		const disposeHost = new ServiceHost()
		const disposeService = lawfulService()
		Object.assign(disposeService.dispose, extra)
		assert.throws(() => disposeHost.register(disposeService), invalidService, JSON.stringify(extra))
		assert.equal(disposeHost.runningCount, 0)
	}
})

test('fix2509 contrast: an error-only service refuses the same way', () => {
	assert.throws(() => new ServiceHost().register({ error: 'refused' }), invalidService)
})
