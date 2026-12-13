// fix321-event-bridge-emit-isolation.test.mjs — 3.0.21 regression
// tests (batch 321, item 48): HB-676 addendum 98 — the
// ClientEventBridge emit side was not isolated: a host service
// bus whose emit threw synchronously escaped the bridge handler
// raw, and an async host emit rejection orphaned. The bridge now
// binds one emit snapshot at construction and isolates every
// forward (sync throw caught, async result settled).
// Fully offline; fake buses only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ClientEventBridge } from '../dist/esm/services/event-bridge.js'

const tick = () => new Promise((resolve) => setTimeout(resolve, 20))

const fakeClientBus = () => {
	const handlers = {}
	return {
		handlers,
		on: (event, handler) => {
			handlers[event] = handler
			return () => {
				delete handlers[event]
			}
		}
	}
}

test('HB-676 add. 98: a synchronously throwing host emit is isolated inside the bridge handler', () => {
	const clientBus = fakeClientBus()
	const serviceBus = {
		emit: () => {
			throw new Error('host emit boom')
		}
	}
	const bridge = new ClientEventBridge(clientBus, serviceBus)
	bridge.start()
	assert.doesNotThrow(() => clientBus.handlers.connection({ state: 'open' }))
	assert.doesNotThrow(() => clientBus.handlers.close({ reason: 'x' }))
	assert.doesNotThrow(() => clientBus.handlers.creds({}))
	bridge.dispose()
})

test('HB-676 add. 98: an async host emit rejection is settled, never orphaned', async () => {
	let unhandled = 0
	const onUnhandled = () => {
		unhandled += 1
	}
	process.on('unhandledRejection', onUnhandled)
	try {
		const clientBus = fakeClientBus()
		const serviceBus = {
			emit: async () => {
				throw new Error('async host emit boom')
			}
		}
		const bridge = new ClientEventBridge(clientBus, serviceBus)
		bridge.start()
		clientBus.handlers.connection({ state: 'open' })
		clientBus.handlers.creds({})
		await tick()
		await tick()
		assert.equal(unhandled, 0)
		bridge.dispose()
	} finally {
		process.off('unhandledRejection', onUnhandled)
	}
})

test('HB-676 add. 98: the bridge forwards through the emit snapshot bound at construction', () => {
	const clientBus = fakeClientBus()
	const forwarded = []
	let reads = 0
	const serviceBus = {
		get emit() {
			reads += 1
			if (reads > 1) {
				throw new Error('emit getter flipped')
			}

			return (event, payload) => {
				forwarded.push({ event, payload })
			}
		}
	}
	const bridge = new ClientEventBridge(clientBus, serviceBus)
	bridge.start()
	assert.doesNotThrow(() => clientBus.handlers.connection({ state: 'open' }))
	assert.deepEqual(forwarded, [{ event: 'connection.update', payload: { connection: 'open', isOnline: true } }])
	bridge.dispose()
})

test('HB-676 add. 98 control: a healthy host bus still receives every bridged event', () => {
	const clientBus = fakeClientBus()
	const forwarded = []
	const serviceBus = {
		emit: (event, payload) => {
			forwarded.push({ event, payload })
		}
	}
	const bridge = new ClientEventBridge(clientBus, serviceBus)
	bridge.start()
	clientBus.handlers.connection({ state: 'open' })
	clientBus.handlers.close({ reason: 'gone' })
	clientBus.handlers.creds({})
	assert.deepEqual(
		forwarded.map((entry) => entry.event),
		['connection.update', 'connection.update', 'creds.update']
	)
	assert.deepEqual(forwarded[1].payload, { connection: 'closed', isOnline: false, reason: 'gone' })
	bridge.dispose()
})
