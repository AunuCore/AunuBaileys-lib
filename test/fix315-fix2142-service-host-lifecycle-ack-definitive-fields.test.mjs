// fix2142 (HB-676 addendum 261): judgeLifecycleAck only
// refused false/null, so a start/dispose ack of
// { acknowledged: false }, { error: … }, a primitive, or an
// array read as success — a refused start was recorded
// running (never retried) and a refused dispose recorded
// released (restart over live resources, no retry). Only a
// void or plain-object ack without definitive fields is
// lawful now, faulting service/<phase>-refused like
// false/null. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ServiceHost } from '../dist/esm/services/host.js'

const REFUSED_ACKS = [{ acknowledged: false }, { error: 'refused' }, 0, 'ERR', true, []]

test('fix2142 control: void and plain-object acks start and dispose cleanly', async () => {
	for (const ack of [undefined, {}, { acknowledged: true, error: '' }]) {
		const host = new ServiceHost()
		host.register({ name: 'svc', start: () => ack, dispose: () => ack })
		assert.deepEqual(await host.startAll(), [])
		assert.equal(host.runningCount, 1)
		assert.deepEqual(await host.disposeAll(), [])
		assert.equal(host.runningCount, 0)
	}
})

test('fix2142: a definitive start ack faults, is not recorded running, and retries', async () => {
	for (const ack of REFUSED_ACKS) {
		let answer = ack
		const host = new ServiceHost()
		host.register({ name: 'svc', start: () => answer, dispose: () => {} })
		const faults = await host.startAll()
		assert.equal(faults.length, 1, `ack ${JSON.stringify(ack)} must fault`)
		assert.equal(faults[0].phase, 'start')
		assert.equal(faults[0].error.code, 'service/start-refused')
		assert.equal(host.runningCount, 0, 'a refused start is not recorded running')
		answer = undefined
		assert.deepEqual(await host.startAll(), [], 'the retry starts it')
		assert.equal(host.runningCount, 1)
		await host.disposeAll()
	}
})

test('fix2142: a definitive dispose ack faults, stays recorded, and retries', async () => {
	for (const ack of REFUSED_ACKS) {
		let answer = ack
		const host = new ServiceHost()
		host.register({ name: 'svc', start: () => {}, dispose: () => answer })
		await host.startAll()
		const faults = await host.disposeAll()
		assert.equal(faults.length, 1, `ack ${JSON.stringify(ack)} must fault`)
		assert.equal(faults[0].phase, 'dispose')
		assert.equal(faults[0].error.code, 'service/dispose-refused')
		assert.equal(host.runningCount, 1, 'a refused dispose stays recorded for retry')
		answer = {}
		assert.deepEqual(await host.disposeAll(), [], 'an object ack releases on retry')
		assert.equal(host.runningCount, 0)
	}
})

test('fix2142 contrast: false/null acks already faulted the same way', async () => {
	for (const ack of [false, null]) {
		const host = new ServiceHost()
		host.register({ name: 'svc', start: () => ack, dispose: () => ack })
		const startFaults = await host.startAll()
		assert.equal(startFaults.length, 1)
		assert.equal(startFaults[0].error.code, 'service/start-refused')
		assert.equal(host.runningCount, 0)
	}
})
