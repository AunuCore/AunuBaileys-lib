// fix328-fix1199 — HB-856 addendum 2: a Mex capping
// update without total_quota emitted the recorded empty
// update and stopped the scan, shadowing a quota-bearing
// update behind it in the same stanza. The empty emit
// now stands only when no quota-bearing candidate
// follows; a stated quota wins the stanza.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

const enc = new TextEncoder()
const SERVER = '@s.whatsapp.net'

const makeNotifications = () => {
	const events = []
	const bus = new TypedBus()
	bus.on('message-capping.update', (payload) => events.push(JSON.parse(JSON.stringify(payload))))
	let handler
	const port = {
		onNode: (tag, h) => {
			handler = h
			return () => {}
		}
	}
	const svc = new NotificationsService(port, bus, {})
	svc.start()
	return { events, push: (node) => handler(node), svc }
}

const notif = (children) => ({ tag: 'notification', attrs: { from: SERVER, id: 'n1', type: 'mex' }, content: children })
const mexUpdate = (payload) => ({
	tag: 'update',
	attrs: { op_name: 'MessageCappingInfoNotification' },
	content: enc.encode(JSON.stringify({ data: { xwa2_notify_new_chat_messages_capping_info_update: payload } }))
})
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('HB-856 add. 2: a quota-less update does not shadow the quota update behind it', async () => {
	const { events, push, svc } = makeNotifications()
	try {
		push(notif([mexUpdate({}), mexUpdate({ total_quota: 5000 })]))
		await sleep(10)
		assert.deepEqual(events, [{ cap: 5000 }], 'the stated quota wins; no empty emit shadows it')
	} finally {
		svc.dispose?.()
	}
})

test('HB-856 add. 2 control: a lone quota-less update keeps the recorded empty emit', async () => {
	const { events, push, svc } = makeNotifications()
	try {
		push(notif([mexUpdate({})]))
		await sleep(10)
		assert.deepEqual(events, [{}])
	} finally {
		svc.dispose?.()
	}
})

test('HB-856 add. 2 control: a quota update ahead of a quota-less one still wins once', async () => {
	const { events, push, svc } = makeNotifications()
	try {
		push(notif([mexUpdate({ total_quota: 5000 }), mexUpdate({})]))
		await sleep(10)
		assert.deepEqual(events, [{ cap: 5000 }])
	} finally {
		svc.dispose?.()
	}
})

test('HB-856 add. 2 control: a garbage quota still does not shadow a valid one (addendum 1)', async () => {
	const { events, push, svc } = makeNotifications()
	try {
		push(notif([mexUpdate({ total_quota: 'abc' }), mexUpdate({ total_quota: 5000 })]))
		await sleep(10)
		assert.deepEqual(events, [{ cap: 5000 }])
	} finally {
		svc.dispose?.()
	}
})
