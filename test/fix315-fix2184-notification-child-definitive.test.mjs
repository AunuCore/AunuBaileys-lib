// fix2184 (HB-657 addendum 13): a group/devices
// notification child carrying a definitive refusal field
// beside lawful material still emitted the roster change
// and fired the device-cache callback. The child now
// skips like an unrecorded one. Fully offline.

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

const notify = async ({ from, type, children, options = {} }) => {
	const bus = new TypedBus()
	const events = []
	const updates = []
	bus.on('group-participants.update', (payload) => events.push(payload))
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
		...options,
		onDevicesUpdate: (update) => updates.push(update)
	})
	service.start()
	handler(node('notification', { from, id: 'N1', type }, children))
	await tick()
	service.dispose()
	return { events, updates }
}

const removeChild = (extra = {}) =>
	node('remove', {}, [node('participant', { jid: '628111@s.whatsapp.net' })], extra)
const groupStanza = (children) => ({ from: '12345@g.us', type: 'w:gp2', children })

const updateChild = (extra = {}) =>
	node('update', {}, [node('device', { jid: '628999:1@s.whatsapp.net' })], extra)
const devicesStanza = (children) => ({ from: '628999@s.whatsapp.net', type: 'devices', children })

test('fix2184 control: lawful remove and update children emit and call back', async () => {
	const group = await notify(groupStanza([removeChild()]))
	assert.deepEqual(
		group.events.map((event) => [event.id, event.action, event.participants]),
		[['12345@g.us', 'remove', ['628111@s.whatsapp.net']]]
	)
	const devices = await notify(devicesStanza([updateChild()]))
	assert.equal(devices.updates.length, 1)
	assert.equal(devices.updates[0].action, 'update')
	assert.equal(devices.updates[0].devices.length, 1)
})

test('fix2184: a definitive group child emits no roster change', async () => {
	for (const extra of [{ error: 'not landed' }, { acknowledged: false }]) {
		const { events } = await notify(groupStanza([removeChild(extra)]))
		assert.deepEqual(events, [], JSON.stringify(extra))
	}
})

test('fix2184: a definitive devices child fires no callback', async () => {
	for (const extra of [{ error: 'not landed' }, { acknowledged: false }]) {
		const { updates } = await notify(devicesStanza([updateChild(extra)]))
		assert.deepEqual(updates, [], JSON.stringify(extra))
	}
})

test('fix2184 contrast: error-only children emit and call back nothing', async () => {
	const group = await notify(groupStanza([node('error', {}, undefined, { error: 'not landed' })]))
	assert.deepEqual(group.events, [])
	const devices = await notify(devicesStanza([node('error', {}, undefined, { error: 'not landed' })]))
	assert.deepEqual(devices.updates, [])
})

test('fix2184: a lawful child behind a definitive one still lands', async () => {
	const group = await notify(groupStanza([removeChild({ error: 'not landed' }), removeChild()]))
	assert.equal(group.events.length, 1)
	const devices = await notify(devicesStanza([updateChild({ acknowledged: false }), updateChild()]))
	assert.equal(devices.updates.length, 1)
})
