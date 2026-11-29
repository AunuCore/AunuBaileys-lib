// Bus + lifecycle invariant tests (Bagian A): dispose must return the
// system to zero listeners/timers, and listener failures stay isolated.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ReconnectTimer, backoffDelay } from '../dist/esm/kernel/transport/index.js'

test('bus delivers events and unsubscribes cleanly', () => {
	const bus = new TypedBus()
	let seen = 0
	const off = bus.on('tick', () => seen++)
	bus.emit('tick', 1)
	off()
	bus.emit('tick', 2)
	assert.equal(seen, 1)
	bus.dispose()
})

test('bus dispose returns listener count to zero and rejects new listeners', () => {
	const bus = new TypedBus()
	bus.on('a', () => {})
	bus.on('a', () => {})
	bus.on('b', () => {})
	assert.equal(bus.listenerCount(), 3)
	bus.dispose()
	assert.equal(bus.listenerCount(), 0)
	assert.throws(
		() => bus.on('a', () => {}),
		(err) => err.name === 'KernelError' && err.code === 'bus/disposed'
	)
	bus.dispose() // idempotent
})

test('a throwing listener never blocks the others; failures reach the error hook', async () => {
	const errors = []
	const bus = new TypedBus((error, event) => errors.push({ error, event }))
	let reached = 0
	bus.on('boom', () => {
		throw new Error('listener exploded')
	})
	bus.on('boom', () => reached++)
	bus.on('boom', async () => {
		throw new Error('async exploded')
	})
	bus.emit('boom', null)
	await new Promise((resolve) => setImmediate(resolve))
	assert.equal(reached, 1)
	assert.equal(errors.length, 2)
	assert.equal(errors[0].event, 'boom')
	bus.dispose()
})

test('without an error hook, listener failures are counted instead', () => {
	const bus = new TypedBus()
	bus.on('boom', () => {
		throw new Error('quiet failure')
	})
	bus.emit('boom', null)
	assert.equal(bus.listenerErrorCount, 1)
	bus.dispose()
})

test('backoff is deterministic and capped', () => {
	assert.equal(backoffDelay(0), 1000)
	assert.equal(backoffDelay(1), 2000)
	assert.equal(backoffDelay(2), 4000)
	assert.equal(backoffDelay(30), 60_000)
	assert.equal(backoffDelay(3, { baseMs: 100, factor: 3, maxMs: 1000 }), 1000)
	assert.equal(backoffDelay(-5), 1000)
})

test('reconnect timer fires once, stops cleanly, and reports no pending timer after stop', async () => {
	let fired = 0
	const timer = new ReconnectTimer({ baseMs: 10, factor: 2, maxMs: 50 }, () => fired++)
	timer.schedule()
	assert.equal(timer.pending, true)
	await new Promise((resolve) => setTimeout(resolve, 40))
	assert.equal(fired, 1)
	assert.equal(timer.pending, false)

	timer.schedule()
	timer.stop()
	assert.equal(timer.pending, false)
	await new Promise((resolve) => setTimeout(resolve, 40))
	assert.equal(fired, 1) // the stopped schedule never fired
})
