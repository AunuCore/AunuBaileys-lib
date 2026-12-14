// fix323-appstate-bus-off-refcount.test.mjs — batch 3.0.23 item 51
// (HB-795 addendum 50): TypedBus.off() deleted the shared
// registration record outright, ignoring the refcount the
// unsubscribe handles honour — one owner's off() silently
// killed the second owner's live subscription. off() now
// removes one subscription instance: the record leaves
// only when its refcount reaches zero.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/bus.js'

test('HB-795 add.50: off() by one owner leaves the second owner subscribed', () => {
	const bus = new TypedBus()
	let calls = 0
	const handler = () => {
		calls += 1
	}
	bus.on('ev', handler)
	const offB = bus.on('ev', handler)
	assert.equal(bus.listenerCount('ev'), 1)
	bus.emit('ev', undefined)
	assert.equal(calls, 1)

	bus.off('ev', handler)
	assert.equal(bus.listenerCount('ev'), 1, 'one subscription instance remains')
	bus.emit('ev', undefined)
	assert.equal(calls, 2, 'the second owner still receives the event')

	offB()
	assert.equal(bus.listenerCount('ev'), 0)
	bus.emit('ev', undefined)
	assert.equal(calls, 2)
	bus.dispose()
})

test('HB-795 add.50 control: off() removes a single-owner subscription, and two off() calls remove two instances', () => {
	const bus = new TypedBus()
	let calls = 0
	const handler = () => {
		calls += 1
	}
	bus.on('ev', handler)
	bus.off('ev', handler)
	assert.equal(bus.listenerCount('ev'), 0)
	bus.emit('ev', undefined)
	assert.equal(calls, 0)

	bus.on('ev', handler)
	bus.on('ev', handler)
	bus.off('ev', handler)
	bus.off('ev', handler)
	assert.equal(bus.listenerCount('ev'), 0)
	bus.emit('ev', undefined)
	assert.equal(calls, 0)
	bus.dispose()
})

test('HB-795 add.50: a stale handle after off()+re-subscribe cannot delete the newer registration', () => {
	const bus = new TypedBus()
	let calls = 0
	const handler = () => {
		calls += 1
	}
	const stale = bus.on('ev', handler)
	bus.off('ev', handler)
	bus.on('ev', handler)
	stale()
	assert.equal(bus.listenerCount('ev'), 1, 'the newer registration survives the stale handle')
	bus.emit('ev', undefined)
	assert.equal(calls, 1)
	bus.dispose()
	assert.equal(bus.listenerCount('ev'), 0)
})
