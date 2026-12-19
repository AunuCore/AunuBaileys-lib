// fix325-g1b-devices-hosted-router.test.mjs — batch 3.0.25 G1b
// item 265 (HB-657 addendum 10): the devices router gate was suffix-only (@s.whatsapp.net/@lid) — a hosted peer's device change never reached the parser and the host device cache went stale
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
	const updates = []
	const service = new NotificationsService(port, new TypedBus(), { onDevicesUpdate: (update) => updates.push(update) })
	service.start()
	const emit = async (from, deviceJid) => {
		handlers.get('notification')?.(
			node('notification', { type: 'devices', from, id: `D-${from}`, t: '1700000002' }, [
				node('add', {}, [node('device', { jid: deviceJid })])
			])
		)
		await tick()
	}
	return { service, updates, emit }
}

test('item 265: a hosted PN peer device change reaches the callback', async () => {
	const { service, updates, emit } = makeNotifications()
	await emit('628111@hosted', '628111:3@hosted')
	// fix1504 (HB-657 addendum 12): the callback user folds
	// the hosted host to the canonical user form; the device
	// jids keep their hosted form.
	assert.deepEqual(updates, [{ user: '628111@s.whatsapp.net', action: 'add', devices: ['628111:3@hosted'] }])
	service.dispose()
})

test('item 265: a hosted-LID peer device change reaches the callback', async () => {
	const { service, updates, emit } = makeNotifications()
	await emit('628999@hosted.lid', '628999:2@hosted.lid')
	assert.deepEqual(updates, [{ user: '628999@lid', action: 'add', devices: ['628999:2@hosted.lid'] }])
	service.dispose()
})

test('item 265 control: a plain PN peer still reaches the callback', async () => {
	const { service, updates, emit } = makeNotifications()
	await emit('628111:3@s.whatsapp.net', '628111:3@s.whatsapp.net')
	assert.deepEqual(updates, [{ user: '628111@s.whatsapp.net', action: 'add', devices: ['628111:3@s.whatsapp.net'] }])
	service.dispose()
})

test('item 265 control: a non-user sender still earns no callback', async () => {
	const { service, updates, emit } = makeNotifications()
	await emit('120363000000000111@g.us', '120363000000000111:1@g.us')
	assert.deepEqual(updates, [])
	service.dispose()
})
