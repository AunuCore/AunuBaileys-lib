// fix325-g1b-mex-quota-wrongtype.test.mjs — batch 3.0.25 G1b
// item 267 (HB-856 addendum 1): a total_quota present with a non-number/string type fell through to the empty emit and returned true, shadowing a valid capping update behind it in the same stanza
// Trials fail without the fix; controls pin healthy input.


import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'

import { NotificationsService } from '../dist/esm/services/notifications.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const tick = () => new Promise((resolve) => setTimeout(resolve, 10))

const makeNotifications = () => {
	const handlers = new Map()
	const port = {
		onNode(tag, handler) {
			handlers.set(tag, handler)
			return () => handlers.delete(tag)
		},
		sendNode: () => {}
	}
	const bus = new TypedBus()
	const events = []
	bus.on('message-capping.update', (payload) => events.push(payload))
	const service = new NotificationsService(port, bus)
	service.start()
	return { handlers, events, service }
}

const cappingUpdate = (payload) =>
	node('update', { op_name: 'MessageCappingInfoNotification' }, new TextEncoder().encode(JSON.stringify({ data: { xwa2_notify_new_chat_messages_capping_info_update: payload } })))

const emitMex = async (handlers, updates) => {
	handlers.get('notification')?.(node('notification', { type: 'mex', from: 's.whatsapp.net', id: 'M1', t: '1700000002' }, updates))
	await tick()
}

test('item 267: a boolean quota does not shadow the valid capping update behind it', async () => {
	const { handlers, events, service } = makeNotifications()
	await emitMex(handlers, [cappingUpdate({ total_quota: true }), cappingUpdate({ total_quota: 5 })])
	assert.deepEqual(events, [{ cap: 5 }])
	service.dispose()
})

test('item 267: object, array, and null quotas are unusable updates too', async () => {
	for (const quota of [{}, [], null]) {
		const { handlers, events, service } = makeNotifications()
		await emitMex(handlers, [cappingUpdate({ total_quota: quota }), cappingUpdate({ total_quota: 7 })])
		assert.deepEqual(events, [{ cap: 7 }], `quota ${JSON.stringify(quota)} must not win the stanza`)
		service.dispose()
	}
})

test('item 267 control: an absent quota keeps the recorded empty update', async () => {
	const { handlers, events, service } = makeNotifications()
	await emitMex(handlers, [cappingUpdate({ used_quota: 3 })])
	assert.deepEqual(events, [{}])
	service.dispose()
})

test('item 267 control: a garbage string quota still yields to the valid update', async () => {
	const { handlers, events, service } = makeNotifications()
	await emitMex(handlers, [cappingUpdate({ total_quota: 'abc' }), cappingUpdate({ total_quota: 5 })])
	assert.deepEqual(events, [{ cap: 5 }])
	service.dispose()
})
