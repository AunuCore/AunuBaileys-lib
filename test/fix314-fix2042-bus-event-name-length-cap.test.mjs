// fix2042 (HB-795 addendum 144): bus event names had count caps
// but no length cap, so megabyte-long names rode as Map keys.
// An overlong name now refuses bus/invalid-argument at every
// entry point. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'

test('fix2042: an overlong event name refuses on on/emit/listenerCount', () => {
	const bus = new TypedBus()
	const huge = 'e'.repeat(100_000)
	for (const run of [
		() => bus.on(huge, () => {}),
		() => bus.emit(huge, {}),
		() => bus.listenerCount(huge),
		() => bus.on('e'.repeat(257), () => {})
	]) {
		assert.throws(run, (err) => err.code === 'bus/invalid-argument')
	}
	bus.dispose()
})

test('fix2042 control: names at and under the cap still register and emit', () => {
	const bus = new TypedBus()
	let seen = 0
	bus.on('e'.repeat(256), () => { seen += 1 })
	bus.on('message.upsert', () => { seen += 1 })
	bus.emit('e'.repeat(256), {})
	bus.emit('message.upsert', {})
	assert.equal(seen, 2)
	assert.equal(bus.listenerCount('message.upsert'), 1)
	bus.dispose()
})
