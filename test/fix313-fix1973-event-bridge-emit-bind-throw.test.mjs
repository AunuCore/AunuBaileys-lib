// fix1973 (HB-775 addendum 35): ClientEventBridge bound the
// service-bus emit without a guard, so a bind that throws
// escaped construction as a raw host Error. It now refuses
// service/invalid-request. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ClientEventBridge } from '../dist/esm/services/event-bridge.js'
const bindThrowing = () => {
	const fn = () => {}
	fn.bind = () => {
		throw new Error('bind boom')
	}
	return fn
}

const clientBus = { on: () => () => {} }

test('fix1973: a service-bus emit bind that throws refuses structured', () => {
	assert.throws(
		() => new ClientEventBridge(clientBus, { emit: bindThrowing() }),
		(err) => err.code === 'service/invalid-request' && /could not be bound/.test(err.message)
	)
})

test('fix1973 control: a normal service bus constructs, a non-function emit refuses structured', () => {
	const bridge = new ClientEventBridge(clientBus, { emit: () => {} })
	bridge.dispose()
	assert.throws(() => new ClientEventBridge(clientBus, { emit: 42 }), (err) => err.code === 'service/invalid-request')
})
