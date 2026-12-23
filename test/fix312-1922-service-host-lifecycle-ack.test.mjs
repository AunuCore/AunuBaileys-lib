// fix1922 (HB-676 addendum 193): ServiceHost discarded the
// start/dispose ack, so a service answering false/null was
// recorded running (never retried) or released (restarted
// over live resources). A false/null ack now faults like a
// throw; void/object stays lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ServiceHost } from '../dist/esm/services/host.js'

for (const ack of [false, null, Promise.resolve(false)]) {
	test(`fix1922: a start ack of ${String(ack)} faults and stays retryable`, async () => {
		let starts = 0
		let answer = ack
		const host = new ServiceHost()
		host.register({
			name: 'svc',
			start: () => {
				starts += 1
				return answer
			},
			dispose: () => {}
		})
		const faults = await host.startAll()
		assert.equal(faults.length, 1)
		assert.equal(faults[0].phase, 'start')
		assert.equal(faults[0].error.code, 'service/start-refused')
		assert.equal(host.runningCount, 0, 'a refused start is not recorded running')
		answer = undefined
		assert.deepEqual(await host.startAll(), [], 'the retry starts it')
		assert.equal(starts, 2)
		assert.equal(host.runningCount, 1)
		await host.disposeAll()
	})
}

for (const ack of [false, null, Promise.resolve(null)]) {
	test(`fix1922: a dispose ack of ${String(ack)} faults and stays recorded`, async () => {
		let answer = ack
		const host = new ServiceHost()
		host.register({ name: 'svc', start: () => {}, dispose: () => answer })
		await host.startAll()
		const faults = await host.disposeAll()
		assert.equal(faults.length, 1)
		assert.equal(faults[0].phase, 'dispose')
		assert.equal(faults[0].error.code, 'service/dispose-refused')
		assert.equal(host.runningCount, 1, 'a refused dispose stays recorded for retry')
		answer = {}
		assert.deepEqual(await host.disposeAll(), [], 'an object ack releases on retry')
		assert.equal(host.runningCount, 0)
	})
}

test('fix1922 control: void acks start and dispose cleanly', async () => {
	const host = new ServiceHost()
	host.register({ name: 'svc', start: () => {}, dispose: () => {} })
	assert.deepEqual(await host.startAll(), [])
	assert.equal(host.runningCount, 1)
	assert.deepEqual(await host.disposeAll(), [])
	assert.equal(host.runningCount, 0)
})
