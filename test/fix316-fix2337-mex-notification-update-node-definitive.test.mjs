// fix2337 (HB-856 addendum 7): a Mex <update> node
// carrying a definitive refusal field beside its lawful
// capping/reachout payload still emitted, although the
// JSON envelope inside it was already judged (fix2179).
// The node now states nothing. Fully offline.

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

const notifyMex = async (children) => {
	const bus = new TypedBus()
	const events = []
	bus.on('message-capping.update', (payload) => events.push(['cap', payload]))
	bus.on('reachout-timelock.update', (payload) => events.push(['reachout', payload.isActive]))
	let handler
	const port = {
		onNode: (tag, fn) => {
			handler = fn
			return () => {}
		},
		sendNode: () => {},
		query: async () => ({ tag: 'iq', attrs: {} })
	}
	const service = new NotificationsService(port, bus)
	service.start()
	handler(node('notification', { from: 's.whatsapp.net', id: 'N1', type: 'mex' }, children))
	await tick()
	service.dispose()
	return events
}

const capping = (extra = {}) =>
	node(
		'update',
		{ op_name: 'MessageCappingInfoNotification' },
		new TextEncoder().encode(
			JSON.stringify({ data: { xwa2_notify_new_chat_messages_capping_info_update: { total_quota: 42 } } })
		),
		extra
	)
const reachout = (extra = {}) =>
	node(
		'update',
		{ op_name: 'NotificationUserReachoutTimelockUpdate' },
		new TextEncoder().encode(
			JSON.stringify({ data: { xwa2_notify_account_reachout_timelock: { is_active: true } } })
		),
		extra
	)

test('fix2337 control: lawful update nodes emit cap and reachout state', async () => {
	assert.deepEqual(await notifyMex([capping()]), [['cap', { cap: 42 }]])
	assert.deepEqual(await notifyMex([reachout()]), [['reachout', true]])
})

test('fix2337: a definitive update node emits nothing', async () => {
	for (const extra of [{ error: 'not landed' }, { acknowledged: false }, { errors: ['not landed'] }]) {
		assert.deepEqual(await notifyMex([capping(extra)]), [], JSON.stringify(extra))
		assert.deepEqual(await notifyMex([reachout(extra)]), [], JSON.stringify(extra))
	}
})

test('fix2337 contrast: an unrecorded update operation emits nothing', async () => {
	assert.deepEqual(await notifyMex([node('update', { op_name: 'SomethingElse' }, new TextEncoder().encode('{}'))]), [])
})

test('fix2337: a lawful update behind a definitive one still lands', async () => {
	assert.deepEqual(await notifyMex([capping({ error: 'not landed' }), capping()]), [['cap', { cap: 42 }]])
	assert.deepEqual(await notifyMex([reachout({ acknowledged: false }), reachout()]), [['reachout', true]])
})
