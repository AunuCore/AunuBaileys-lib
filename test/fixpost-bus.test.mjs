// Regression tests for HB-599 and HB-601: unsubscribe handles are bound
// to their own registration, and dispose() is terminal for async
// listener errors.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'

test('HB-599: a stale unsubscribe handle cannot kill a newer registration of the same handler', () => {
	const bus = new TypedBus()
	let hits = 0
	const handler = () => {
		hits += 1
	}
	const stale = bus.on('e', handler)
	stale()
	const current = bus.on('e', handler)
	stale() // second call of the old handle: must be a no-op
	assert.equal(bus.listenerCount('e'), 1)
	bus.emit('e', null)
	assert.equal(hits, 1)
	current()
	assert.equal(bus.listenerCount('e'), 0)
	bus.emit('e', null)
	assert.equal(hits, 1)
	bus.dispose()
})

test('HB-599 control: the live unsubscribe handle still removes its own registration', () => {
	const bus = new TypedBus()
	let hits = 0
	const off = bus.on('e', () => {
		hits += 1
	})
	off()
	off() // idempotent
	assert.equal(bus.listenerCount('e'), 0)
	bus.emit('e', null)
	assert.equal(hits, 0)
	bus.dispose()
})

test('HB-601: an async listener error settling after dispose is never reported', async () => {
	let hookCalls = 0
	const bus = new TypedBus(() => {
		hookCalls += 1
	})
	let rejectIt
	bus.on('e', () => new Promise((_, reject) => {
		rejectIt = reject
	}))
	bus.emit('e', null)
	bus.dispose()
	rejectIt(new Error('late failure'))
	await new Promise((resolve) => setImmediate(resolve))
	assert.equal(hookCalls, 0)
	assert.equal(bus.listenerErrorCount, 0)
})

test('HB-601 control: an async listener error settling before dispose is still reported', async () => {
	const seen = []
	const bus = new TypedBus((error, event) => seen.push({ error, event }))
	bus.on('e', async () => {
		throw new Error('prompt failure')
	})
	bus.emit('e', null)
	await new Promise((resolve) => setImmediate(resolve))
	assert.equal(seen.length, 1)
	assert.equal(seen[0].event, 'e')
	bus.dispose()
})
