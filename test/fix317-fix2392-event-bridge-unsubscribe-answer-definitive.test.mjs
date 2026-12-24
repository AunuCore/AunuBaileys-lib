// fix2392 (HB-899 addendum 23): a lawful unsubscribe handle
// the client bus answered with, carrying a definitive
// refusal field, was committed and called at dispose. It
// now takes the service/invalid-request verdict an
// unlawful handle takes, before it is committed. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ClientEventBridge } from '../dist/esm/services/event-bridge.js'

const invalidRequest = (err) => err && err.code === 'service/invalid-request'
const lawfulServiceBus = () => ({ emit: () => {} })

test('fix2392 control: lawful handles commit and release at dispose', () => {
	let released = 0
	const clientBus = {
		on: () => {
			const off = () => {
				released += 1
			}
			off.error = ''
			return off
		}
	}
	const bridge = new ClientEventBridge(clientBus, lawfulServiceBus())
	bridge.start()
	bridge.dispose()
	assert.equal(released, 3)
})

test('fix2392: a definitive unsubscribe handle refuses start and is never called', () => {
	for (const extra of [{ error: 'not subscribed' }, { acknowledged: false }, { errors: ['not subscribed'] }]) {
		let released = 0
		const clientBus = {
			on: () => Object.assign(() => {
				released += 1
			}, extra)
		}
		const bridge = new ClientEventBridge(clientBus, lawfulServiceBus())
		assert.throws(() => bridge.start(), invalidRequest, JSON.stringify(extra))
		bridge.dispose()
		assert.equal(released, 0, JSON.stringify(extra))
	}
})

test('fix2392 contrast: an error-only handle refuses the same way', () => {
	const clientBus = { on: () => ({ error: 'not subscribed' }) }
	const bridge = new ClientEventBridge(clientBus, lawfulServiceBus())
	assert.throws(() => bridge.start(), invalidRequest)
	bridge.dispose()
})
