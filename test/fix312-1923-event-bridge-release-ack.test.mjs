// fix1923 (HB-676 addendum 194): the event bridge discarded
// the unsubscribe ack, so a false/null release dropped the
// handle and a restart stacked a second subscription,
// forwarding every event twice. The handle is now retained
// like a throw; void stays lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ClientEventBridge } from '../dist/esm/services/event-bridge.js'

const tick = () => new Promise((resolve) => setTimeout(resolve, 10))

const makeBridge = (ackRef) => {
	const handlers = new Map()
	const clientBus = {
		on(event, handler) {
			const set = handlers.get(event) ?? new Set()
			set.add(handler)
			handlers.set(event, set)
			return () => {
				const ack = ackRef.current
				if (ack === undefined) set.delete(handler)
				return ack
			}
		},
		emit(event, payload) {
			for (const handler of [...(handlers.get(event) ?? [])]) handler(payload)
		},
		count: () => [...handlers.values()].reduce((sum, set) => sum + set.size, 0)
	}
	const forwarded = []
	const serviceBus = { emit: (event, payload) => forwarded.push([event, payload]) }
	return { bridge: new ClientEventBridge(clientBus, serviceBus), clientBus, forwarded }
}

for (const ack of [false, null]) {
	test(`fix1923: an unsubscribe ack of ${String(ack)} retains the subscription, no duplicate forward`, async () => {
		const ackRef = { current: ack }
		const { bridge, clientBus, forwarded } = makeBridge(ackRef)
		bridge.start()
		assert.equal(clientBus.count(), 3)
		bridge.dispose()
		bridge.start()
		assert.equal(clientBus.count(), 3, 'restart reuses the retained subscription')
		clientBus.emit('connection', { state: 'open' })
		assert.equal(forwarded.length, 1, 'one event forwards once')
		ackRef.current = undefined
		bridge.dispose()
		assert.equal(clientBus.count(), 0)
	})
}

test('fix1923: an async false ack retains the subscription after settlement', async () => {
	const ackRef = { current: Promise.resolve(false) }
	const { bridge, clientBus, forwarded } = makeBridge(ackRef)
	bridge.start()
	bridge.dispose()
	await tick()
	bridge.start()
	assert.equal(clientBus.count(), 3)
	clientBus.emit('connection', { state: 'open' })
	assert.equal(forwarded.length, 1)
	ackRef.current = undefined
	bridge.dispose()
})

test('fix1923 control: a void ack releases and restart subscribes fresh', () => {
	const ackRef = { current: undefined }
	const { bridge, clientBus, forwarded } = makeBridge(ackRef)
	bridge.start()
	bridge.dispose()
	assert.equal(clientBus.count(), 0)
	bridge.start()
	assert.equal(clientBus.count(), 3)
	clientBus.emit('connection', { state: 'open' })
	assert.equal(forwarded.length, 1)
	bridge.dispose()
})
