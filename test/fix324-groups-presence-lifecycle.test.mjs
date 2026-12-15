// fix324-groups-presence-lifecycle.test.mjs — batch 3.0.24
// items 92/93 (HB-899 addenda 14/15): a failed presence
// unsubscribe was lost at dispose so a restart
// double-emitted, and a non-function groups bus.on()
// handle leaked the handler registration. Trials fail
// without the fix; controls pin healthy lifecycles.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { GroupsService } from '../dist/esm/services/groups.js'
import { PresenceService } from '../dist/esm/services/presence.js'

const USER = '628111@s.whatsapp.net'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

test('item 92: a throwing presence unsubscribe is retained and retried at restart', () => {
	const handlers = new Map()
	let failRelease = true
	const port = {
		onNode(tag, handler) {
			handlers.set(tag, handler)
			return () => {
				if (failRelease) {
					throw new Error('release boom')
				}

				handlers.delete(tag)
			}
		},
		sendNode: () => {},
		creds: () => ({ me: { id: USER } })
	}
	const bus = new TypedBus()
	const events = []
	bus.on('presence.update', (payload) => events.push(payload))
	const presence = new PresenceService(port, bus)
	presence.start()
	handlers.get('presence')?.(node('presence', { from: USER, type: 'available' }))
	assert.equal(events.length, 1)

	presence.dispose()
	assert.throws(() => presence.start(), (err) => err?.code === 'service/invalid-request', 'restart refuses while the retained release still fails')

	failRelease = false
	presence.start()
	assert.equal(handlers.size, 2, 'the retained handles released before the fresh pair subscribes')
	handlers.get('presence')?.(node('presence', { from: USER, type: 'available' }))
	assert.equal(events.length, 2, 'one emit per stanza after restart, never two')
	presence.dispose()
})

test('item 92 control: a healthy presence lifecycle emits once per stanza', () => {
	const handlers = new Map()
	const port = {
		onNode(tag, handler) {
			handlers.set(tag, handler)
			return () => handlers.delete(tag)
		},
		sendNode: () => {},
		creds: () => ({ me: { id: USER } })
	}
	const bus = new TypedBus()
	const events = []
	bus.on('presence.update', (payload) => events.push(payload))
	const presence = new PresenceService(port, bus)
	presence.start()
	handlers.get('presence')?.(node('presence', { from: USER, type: 'available' }))
	assert.equal(events.length, 1)
	presence.dispose()
	assert.equal(handlers.size, 0)
})

test('item 93: a non-function groups bus handle rolls the registration back', () => {
	const bus = new TypedBus()
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })
	}
	const originalOn = bus.on.bind(bus)
	bus.on = (event, handler) => {
		originalOn(event, handler)
		return 42
	}
	assert.throws(() => new GroupsService(port, bus), (err) => err?.code === 'service/invalid-request')
	assert.equal(bus.listenerCount('groups.update'), 0, 'the leaked registration is removed')
})

test('item 93: a revoked groups bus handle rolls the registration back', () => {
	const bus = new TypedBus()
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })
	}
	const originalOn = bus.on.bind(bus)
	const { proxy, revoke } = Proxy.revocable(() => {}, {})
	revoke()
	bus.on = (event, handler) => {
		originalOn(event, handler)
		return proxy
	}
	assert.throws(() => new GroupsService(port, bus), (err) => err?.code === 'service/invalid-request')
	assert.equal(bus.listenerCount('groups.update'), 0)
})

test('item 93 control: a healthy groups construction subscribes and disposes cleanly', () => {
	const bus = new TypedBus()
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })
	}
	const groups = new GroupsService(port, bus)
	assert.ok(bus.listenerCount('groups.update') > 0)
	groups.dispose()
	assert.equal(bus.listenerCount('groups.update'), 0)
})
