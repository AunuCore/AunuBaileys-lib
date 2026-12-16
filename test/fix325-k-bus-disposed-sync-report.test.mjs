// fix325-k-bus-disposed-sync-report.test.mjs — Batch 3.0.25
// group K, item 43 (HB-631 addendum 8): TypedBus's
// synchronous emit path reported a listener failure to the
// error hook even when the handler had disposed the bus
// before throwing — the post-teardown delivery the async
// path explicitly drops. reportError now gates on the
// disposed latch at its head, and the failure count
// follows the async rule. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'

test('a handler that disposes the bus then throws does not reach the error hook', () => {
	let hookCalls = 0
	let secondCalls = 0
	const bus = new TypedBus(() => {
		hookCalls += 1
	})
	bus.on('evt', () => {
		bus.dispose()
		throw new Error('boom after teardown')
	})
	bus.on('evt', () => {
		secondCalls += 1
	})
	bus.emit('evt', {})
	assert.equal(bus.isDisposed, true)
	assert.equal(secondCalls, 0)
	assert.equal(hookCalls, 0)
	assert.equal(bus.listenerErrorCount, 0)
})

test('control: a synchronous throw without dispose still reaches the hook', () => {
	let hookCalls = 0
	const bus = new TypedBus(() => {
		hookCalls += 1
	})
	bus.on('evt', () => {
		throw new Error('boom')
	})
	bus.emit('evt', {})
	assert.equal(hookCalls, 1)
})

test('control: without a hook, a post-dispose throw is not counted either', () => {
	const bus = new TypedBus()
	bus.on('evt', () => {
		bus.dispose()
		throw new Error('boom after teardown')
	})
	bus.emit('evt', {})
	assert.equal(bus.listenerErrorCount, 0)
})

test('control: without a hook, a live throw still counts', () => {
	const bus = new TypedBus()
	bus.on('evt', () => {
		throw new Error('boom')
	})
	bus.emit('evt', {})
	assert.equal(bus.listenerErrorCount, 1)
})

test('a hook that disposes the bus before throwing does not count its own failure', () => {
	let bus
	bus = new TypedBus(() => {
		bus.dispose()
		throw new Error('hook boom')
	})
	bus.on('evt', () => {
		throw new Error('listener boom')
	})
	bus.emit('evt', {})
	assert.equal(bus.listenerErrorCount, 0)
})

test('an async failure settling after dispose stays dropped (async parity pin)', async () => {
	let hookCalls = 0
	const bus = new TypedBus(() => {
		hookCalls += 1
	})
	bus.on('evt', async () => {
		bus.dispose()
		throw new Error('async boom after teardown')
	})
	bus.emit('evt', {})
	await new Promise((resolve) => setImmediate(resolve))
	assert.equal(hookCalls, 0)
	assert.equal(bus.listenerErrorCount, 0)
})
