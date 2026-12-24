// fix2339 (HB-657 addendum 16): a nested device entry in
// a devices notification carrying a definitive refusal
// field beside its lawful jid still fired the device-cache
// callback, although the change child above it was already
// judged (fix2184). The entry now skips. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

const tick = () => new Promise((resolve) => setTimeout(resolve, 10))
const node = (tag, attrs = {}, content, extra = {}) => ({
	tag,
	attrs,
	...(content !== undefined ? { content } : {}),
	...extra
})

const notify = async (children) => {
	const bus = new TypedBus()
	const updates = []
	let handler
	const port = {
		onNode: (tag, fn) => {
			handler = fn
			return () => {}
		},
		sendNode: () => {},
		query: async () => ({ tag: 'iq', attrs: {} })
	}
	const service = new NotificationsService(port, bus, {
		onDevicesUpdate: (update) => updates.push(update)
	})
	service.start()
	handler(node('notification', { from: '628222@s.whatsapp.net', id: 'N1', type: 'devices' }, children))
	await tick()
	service.dispose()
	return updates
}

const entry = (jid, extra = {}) => node('device', { jid }, undefined, extra)

test('fix2339 control: a lawful device entry fires the callback', async () => {
	const updates = await notify([node('add', {}, [entry('628222:5@s.whatsapp.net')])])
	assert.deepEqual(updates, [{ user: '628222@s.whatsapp.net', action: 'add', devices: ['628222:5@s.whatsapp.net'] }])
})

test('fix2339: a definitive device entry fires no callback', async () => {
	for (const extra of [{ error: 'not landed' }, { acknowledged: false }, { errors: ['not landed'] }]) {
		assert.deepEqual(await notify([node('add', {}, [entry('628222:5@s.whatsapp.net', extra)])]), [], JSON.stringify(extra))
	}
})

test('fix2339 contrast: a foreign device entry fires no callback', async () => {
	assert.deepEqual(await notify([node('add', {}, [entry('628999:5@s.whatsapp.net')])]), [])
})

test('fix2339: a lawful entry behind a definitive one still lands', async () => {
	const updates = await notify([
		node('add', {}, [entry('628222:5@s.whatsapp.net', { error: 'not landed' }), entry('628222:6@s.whatsapp.net')])
	])
	assert.deepEqual(updates, [{ user: '628222@s.whatsapp.net', action: 'add', devices: ['628222:6@s.whatsapp.net'] }])
})
