// fix2390 (HB-975 addendum 116): a lawful TypedBus error
// hook or handler carrying a definitive refusal field was
// accepted and really called. Each now takes the
// bus/invalid-argument verdict an error-only hook or
// handler already took. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/bus.js'

const invalidArgument = (err) => err && err.code === 'bus/invalid-argument'

test('fix2390 control: lawful hook and handler with empty error spellings still run', () => {
	let hookCalls = 0
	const hook = () => {
		hookCalls += 1
	}
	hook.error = ''
	hook.acknowledged = true
	const bus = new TypedBus(hook)
	let hits = 0
	const handler = () => {
		hits += 1
	}
	handler.error = 0
	handler.errors = []
	bus.on('ping', handler)
	bus.on('ping', () => {
		throw new Error('listener boom')
	})
	bus.emit('ping', undefined)
	assert.equal(hits, 1)
	assert.equal(hookCalls, 1)
	bus.dispose()
})

test('fix2390: a definitive error hook refuses construction', () => {
	for (const extra of [{ error: 'hook refused' }, { acknowledged: false }, { errors: ['hook refused'] }]) {
		const hook = Object.assign(() => {}, extra)
		assert.throws(() => new TypedBus(hook), invalidArgument, JSON.stringify(extra))
	}
})

test('fix2390: a definitive handler refuses registration and never runs', () => {
	for (const extra of [{ error: 'handler refused' }, { acknowledged: false }, { errors: ['handler refused'] }]) {
		const bus = new TypedBus()
		let hits = 0
		const handler = Object.assign(() => {
			hits += 1
		}, extra)
		assert.throws(() => bus.on('ping', handler), invalidArgument, JSON.stringify(extra))
		assert.equal(bus.listenerCount('ping'), 0)
		bus.emit('ping', undefined)
		assert.equal(hits, 0)
		bus.dispose()
	}
})

test('fix2390 contrast: error-only hook and handler already refused', () => {
	assert.throws(() => new TypedBus({ error: 'hook refused' }), invalidArgument)
	const bus = new TypedBus()
	assert.throws(() => bus.on('ping', { error: 'handler refused' }), invalidArgument)
	bus.dispose()
})
