// fix330-fix1372 — HB-657 addendum 11 (batch 3.0.30 item 5):
// the devices binding compared the device server verbatim
// to the sender server, so a hosted account's plain primary
// device was discarded by a hosted sender (and vice versa)
// and the host device cache went stale. The binding is now
// class equality plus userpart; the stated device form is
// carried, only the dedupe key folds.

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
	const emit = async (from, deviceJids) => {
		handlers.get('notification')?.(
			node('notification', { type: 'devices', from, id: `D-${from}`, t: '1700000002' }, [
				node('add', {}, deviceJids.map((jid) => node('device', { jid })))
			])
		)
		await tick()
	}
	return { service, updates, emit }
}

test('fix1372: a hosted sender keeps its plain primary device beside hosted companions', async () => {
	const { service, updates, emit } = makeNotifications()
	await emit('628111@hosted', ['628111@s.whatsapp.net', '628111:3@hosted'])
	assert.deepEqual(updates, [
		{ user: '628111@s.whatsapp.net', action: 'add', devices: ['628111@s.whatsapp.net', '628111:3@hosted'] }
	])
	service.dispose()
})

test('fix1372: a plain sender keeps its hosted companion device', async () => {
	const { service, updates, emit } = makeNotifications()
	await emit('628111@s.whatsapp.net', ['628111:5@hosted', '628111:2@s.whatsapp.net'])
	assert.deepEqual(updates, [
		{ user: '628111@s.whatsapp.net', action: 'add', devices: ['628111:5@hosted', '628111:2@s.whatsapp.net'] }
	])
	service.dispose()
})

test('fix1372: the LID class binds the same way across lid and hosted.lid', async () => {
	const { service, updates, emit } = makeNotifications()
	await emit('628999@hosted.lid', ['628999@lid', '628999:2@hosted.lid'])
	assert.deepEqual(updates, [
		{ user: '628999@lid', action: 'add', devices: ['628999@lid', '628999:2@hosted.lid'] }
	])
	service.dispose()
})

test('fix1372: one device stated in both spellings lists once, first form carried', async () => {
	const { service, updates, emit } = makeNotifications()
	await emit('628111@s.whatsapp.net', ['628111:3@hosted', '628111:3@s.whatsapp.net', '628111@hosted', '628111@s.whatsapp.net'])
	assert.deepEqual(updates, [
		{ user: '628111@s.whatsapp.net', action: 'add', devices: ['628111:3@hosted', '628111@hosted'] }
	])
	service.dispose()
})

test('fix1372 control: a foreign-domain or foreign-user device still earns no place', async () => {
	const { service, updates, emit } = makeNotifications()
	await emit('628111@s.whatsapp.net', ['628111@newsletter', '628111@g.us', '628222:1@s.whatsapp.net', '628111@lid'])
	assert.deepEqual(updates, [], 'class or userpart mismatch still refuses the device')
	service.dispose()
})
