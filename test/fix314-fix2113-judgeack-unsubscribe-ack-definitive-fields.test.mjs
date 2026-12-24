// fix2113 (HB-676 addendum 246): judgeAck read a definitive
// record ack ({acknowledged:false} or a non-empty error) as
// released, so unsubscribe consumers dropped their handle over
// a handler that never detached. It is refused, sync and async;
// void/plain/empty-error records release and a throwing then
// getter still reads released. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { judgeAck } from '../dist/esm/kernel/thenable.js'

for (const [label, ack] of [
	['acknowledged-false', { acknowledged: false }],
	['error-string', { error: 'not released' }],
	['error-object', { error: { code: 'x' } }]
]) {
	test(`fix2113: a sync ${label} record ack is refused`, () => {
		assert.equal(judgeAck(ack, () => {}), 'refused')
	})

	test(`fix2113: an async ${label} record ack is refused`, async () => {
		const verdict = await new Promise((resolve) => {
			assert.equal(judgeAck(Promise.resolve(ack), resolve), 'pending')
		})
		assert.equal(verdict, 'refused')
	})
}

test('fix2113 control: void, plain and empty-error records release', async () => {
	for (const ack of [undefined, {}, { acknowledged: true }, { error: null }, { error: '' }, { error: [] }]) {
		assert.equal(judgeAck(ack, () => {}), 'released')
		const verdict = await new Promise((resolve) => judgeAck(Promise.resolve(ack), resolve))
		assert.equal(verdict, 'released')
	}
})

test('fix2113 control: throwing then/field getters still read released', () => {
	const hostileThen = {}
	Object.defineProperty(hostileThen, 'then', {
		get() {
			throw new Error('then boom')
		}
	})
	assert.equal(judgeAck(hostileThen, () => {}), 'released')
	const hostileField = {}
	Object.defineProperty(hostileField, 'acknowledged', {
		get() {
			throw new Error('field boom')
		}
	})
	assert.equal(judgeAck(hostileField, () => {}), 'released')
})
