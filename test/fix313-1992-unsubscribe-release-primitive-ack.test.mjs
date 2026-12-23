// fix1992 (HB-676 addendum 206): judgeAck read any non-void
// ack other than false/null as released, so every unsubscribe
// consumer dropped its handle over a live handler. Primitive/
// array acks are refused; void/object acks release, and a
// throwing then getter still reads released. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { judgeAck } from '../dist/esm/kernel/thenable.js'

for (const ack of [false, null, 0, '', 'ERR', true, Number.NaN, []]) {
	test(`fix1992: a sync ack of ${String(ack)} is refused`, () => {
		assert.equal(judgeAck(ack, () => {}), 'refused')
	})

	test(`fix1992: an async ack of ${String(ack)} is refused`, async () => {
		const verdict = await new Promise((resolve) => {
			const sync = judgeAck(Promise.resolve(ack), resolve)
			assert.equal(sync, 'pending')
		})
		assert.equal(verdict, 'refused')
	})
}

test('fix1992 control: void and object acks release, sync and async', async () => {
	assert.equal(judgeAck(undefined, () => {}), 'released')
	assert.equal(judgeAck({}, () => {}), 'released')
	assert.equal(judgeAck({ id: 'x' }, () => {}), 'released')
	for (const ack of [undefined, { id: 'x' }]) {
		const verdict = await new Promise((resolve) => judgeAck(Promise.resolve(ack), resolve))
		assert.equal(verdict, 'released')
	}
})

test('fix1992 control: a throwing then getter still reads released', () => {
	const hostile = {}
	Object.defineProperty(hostile, 'then', {
		get() {
			throw new Error('then boom')
		}
	})
	assert.equal(judgeAck(hostile, () => {}), 'released')
})

test('fix1992 control: a rejected ack reports rejected', async () => {
	const verdict = await new Promise((resolve) => judgeAck(Promise.reject(new Error('boom')), resolve))
	assert.equal(verdict, 'rejected')
})
