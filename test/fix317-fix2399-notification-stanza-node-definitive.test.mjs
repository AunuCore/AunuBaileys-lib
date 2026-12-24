// fix2399 (HB-657 addendum 17): a group notification whose
// top stanza node, or the content array it carries, bore a
// definitive refusal field still emitted its roster
// change. The stanza now skips with no emit or callback.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/bus.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

const tick = () => new Promise((resolve) => setTimeout(resolve, 10))
const node = (tag, attrs = {}, content, extra = {}) => ({
	tag,
	attrs,
	...(content !== undefined ? { content } : {}),
	...extra
})

const notify = async (stanza) => {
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
	const service = new NotificationsService(port, bus, {})
	service.start()
	handler(stanza)
	await tick()
	service.dispose()
	bus.dispose()
	return events
}

const removeChild = () => node('remove', {}, [node('participant', { jid: '628111@s.whatsapp.net' })])
const groupStanza = (children, extra = {}) =>
	node('notification', { from: '12345@g.us', id: 'N1', type: 'w:gp2' }, children, extra)

test('fix2399 control: a lawful stanza emits the roster change', async () => {
	const events = await notify(groupStanza([removeChild()], { error: '' }))
	assert.deepEqual(
		events.map((event) => [event.id, event.action, event.participants]),
		[['12345@g.us', 'remove', ['628111@s.whatsapp.net']]]
	)
})

test('fix2399: a definitive stanza node emits nothing', async () => {
	for (const extra of [{ error: 'not landed' }, { acknowledged: false }, { errors: ['not landed'] }]) {
		const events = await notify(groupStanza([removeChild()], extra))
		assert.deepEqual(events, [], JSON.stringify(extra))
	}
})

test('fix2399: a definitive content array emits nothing', async () => {
	for (const extra of [{ error: 'not landed' }, { acknowledged: false }, { errors: ['not landed'] }]) {
		const children = [removeChild()]
		Object.assign(children, extra)
		const events = await notify(groupStanza(children))
		assert.deepEqual(events, [], JSON.stringify(extra))
	}
})

test('fix2399 contrast: an error-only stanza emits nothing', async () => {
	const events = await notify(node('notification', { from: '12345@g.us', id: 'N1', type: 'w:gp2' }, undefined, { error: 'not landed' }))
	assert.deepEqual(events, [])
})
