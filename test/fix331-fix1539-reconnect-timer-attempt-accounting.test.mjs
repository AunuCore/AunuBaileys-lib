// fix1539 — HB-930 addendum 3: ReconnectTimer spent
// the attempt count at arm time and stop() never
// refunded a cancelled arm, so stop() + rearm() +
// schedule() priced the replacement attempt at the
// cancelled one's backoff step. A cancelled arm now
// refunds its attempt; a fired arm keeps its count.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ReconnectTimer } from '../dist/esm/kernel/transport/transport.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('stop refunds a cancelled arm: the rearmed schedule prices the first step again', () => {
	const timer = new ReconnectTimer({ baseMs: 1000, factor: 2, maxMs: 60000 }, () => {})
	assert.equal(timer.schedule(), 1000)
	assert.equal(timer.attempts, 1)
	timer.stop()
	assert.equal(timer.attempts, 0)
	timer.rearm()
	assert.equal(timer.schedule(), 1000)
	assert.equal(timer.attempts, 1)
	timer.stop()
})

test('an arm that fired keeps its count', async () => {
	let fired = 0
	const timer = new ReconnectTimer({ baseMs: 10, factor: 2, maxMs: 60000 }, () => {
		fired += 1
	})
	assert.equal(timer.schedule(), 10)
	await sleep(40)
	assert.equal(fired, 1)
	timer.stop()
	assert.equal(timer.attempts, 1)
	timer.rearm()
	assert.equal(timer.schedule(), 20)
	timer.stop()
})

test('control: reset returns to the first step', () => {
	const timer = new ReconnectTimer({ baseMs: 1000, factor: 2, maxMs: 60000 }, () => {})
	timer.schedule()
	timer.reset()
	assert.equal(timer.attempts, 0)
	assert.equal(timer.schedule(), 1000)
	timer.stop()
})
