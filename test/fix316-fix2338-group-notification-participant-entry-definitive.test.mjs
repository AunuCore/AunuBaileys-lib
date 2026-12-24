// fix2338 (HB-657 addendum 15): a nested participant
// entry in a group notification carrying a definitive
// refusal field beside its lawful jid still emitted the
// roster change, although the action child above it was
// already judged (fix2184). The entry now skips.
// Fully offline.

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
	const events = []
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
	const service = new NotificationsService(port, bus)
	service.start()
	handler(node('notification', { from: '12345@g.us', id: 'N1', type: 'w:gp2' }, children))
	await tick()
	service.dispose()
	return events
}

const entry = (jid, extra = {}) => node('participant', { jid }, undefined, extra)

test('fix2338 control: a lawful participant entry emits the roster change', async () => {
	const events = await notify([node('remove', {}, [entry('628222@s.whatsapp.net')])])
	assert.deepEqual(
		events.map((event) => [event.id, event.action, event.participants]),
		[['12345@g.us', 'remove', ['628222@s.whatsapp.net']]]
	)
})

test('fix2338: a definitive participant entry emits nothing', async () => {
	for (const extra of [{ error: 'not landed' }, { acknowledged: false }, { errors: ['not landed'] }]) {
		assert.deepEqual(await notify([node('remove', {}, [entry('628222@s.whatsapp.net', extra)])]), [], JSON.stringify(extra))
		assert.deepEqual(await notify([node('modify', {}, [entry('628222@s.whatsapp.net', extra)])]), [], JSON.stringify(extra))
	}
})

test('fix2338 contrast: a ghost participant entry emits nothing', async () => {
	assert.deepEqual(await notify([node('remove', {}, [node('participant', {})])]), [])
})

test('fix2338: a lawful entry behind a definitive one still lands', async () => {
	const events = await notify([
		node('remove', {}, [entry('628222@s.whatsapp.net', { error: 'not landed' }), entry('628333@s.whatsapp.net')])
	])
	assert.deepEqual(
		events.map((event) => event.participants),
		[['628333@s.whatsapp.net']]
	)
})
