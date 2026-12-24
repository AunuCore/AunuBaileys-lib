// fix2179 (HB-856 addendum 6): the Mex notification parsers
// read data[path] without judging the envelope, so a push
// whose envelope stated failure (errors / error /
// acknowledged:false) still emitted the quota cap and the
// restriction state in its data. A definitive envelope is
// now an unusable candidate and the scan continues past it.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

const tick = () => new Promise((resolve) => setTimeout(resolve, 10))
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

const notifyMex = async (children) => {
	const bus = new TypedBus()
	const events = []
	bus.on('message-capping.update', (payload) => events.push(['cap', payload]))
	bus.on('reachout-timelock.update', (payload) => events.push(['reachout', payload.isActive, payload.enforcementType]))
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

const capping = (envelope) =>
	node(
		'update',
		{ op_name: 'MessageCappingInfoNotification' },
		new TextEncoder().encode(
			JSON.stringify({ ...envelope, data: { xwa2_notify_new_chat_messages_capping_info_update: { total_quota: 5 } } })
		)
	)
const reachout = (envelope) =>
	node(
		'update',
		{ op_name: 'NotificationUserReachoutTimelockUpdate' },
		new TextEncoder().encode(
			JSON.stringify({ ...envelope, data: { xwa2_notify_account_reachout_timelock: { is_active: true } } })
		)
	)

test('fix2179 control: lawful envelopes emit cap and reachout state', async () => {
	assert.deepEqual(await notifyMex([capping({})]), [['cap', { cap: 5 }]])
	assert.deepEqual(await notifyMex([reachout({})]), [['reachout', true, 'DEFAULT']])
	assert.deepEqual(await notifyMex([capping({ errors: [], error: '' })]), [['cap', { cap: 5 }]])
})

test('fix2179: a definitive capping envelope emits no cap', async () => {
	for (const envelope of [{ errors: [{ message: 'failed' }] }, { error: 'failed' }, { acknowledged: false }]) {
		assert.deepEqual(await notifyMex([capping(envelope)]), [], JSON.stringify(envelope))
	}
})

test('fix2179: a definitive reachout envelope emits no restriction state', async () => {
	for (const envelope of [{ errors: [{ message: 'failed' }] }, { error: 'failed' }, { acknowledged: false }]) {
		assert.deepEqual(await notifyMex([reachout(envelope)]), [], JSON.stringify(envelope))
	}
})

test('fix2179 contrast: an errors-only envelope emits nothing', async () => {
	const errorsOnly = node(
		'update',
		{ op_name: 'MessageCappingInfoNotification' },
		new TextEncoder().encode(JSON.stringify({ errors: [{ message: 'failed' }] }))
	)
	assert.deepEqual(await notifyMex([errorsOnly]), [])
})

test('fix2179: the scan continues past a definitive candidate to a lawful one', async () => {
	const lawfulCap = node(
		'update',
		{ op_name: 'MessageCappingInfoNotification' },
		new TextEncoder().encode(
			JSON.stringify({ data: { xwa2_notify_new_chat_messages_capping_info_update: { total_quota: 7 } } })
		)
	)
	assert.deepEqual(await notifyMex([capping({ error: 'failed' }), lawfulCap]), [['cap', { cap: 7 }]])
	assert.deepEqual(await notifyMex([reachout({ acknowledged: false }), reachout({})]), [['reachout', true, 'DEFAULT']])
})
