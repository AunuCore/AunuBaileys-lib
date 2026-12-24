// fix2460 (HB-657 addendum 18): a participant entry in a
// group join-request or member-tag notification carrying a
// definitive refusal field beside its lawful jid still
// emitted group.join-request / group.member-tag.update,
// although the participant-action entries were already
// judged (fix2338). The entry now skips like a ghost one.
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
	bus.on('group.join-request', (payload) => events.push(['group.join-request', payload]))
	bus.on('group.member-tag.update', (payload) => events.push(['group.member-tag.update', payload]))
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
	bus.dispose()
	return events
}

const entry = (jid, extra = {}) => node('participant', { jid }, undefined, extra)
const requestChild = (entries, tag = 'request') => node(tag, {}, entries)
const memberTagChild = (entries) => node('member_tag', {}, entries)
const definitiveExtras = [{ error: 'not landed' }, { acknowledged: false }, { errors: ['not landed'] }]

test('fix2460 control: lawful entries emit join-request and member-tag', async () => {
	const events = await notify([
		requestChild([entry('628222@s.whatsapp.net')]),
		memberTagChild([entry('628333@s.whatsapp.net')])
	])
	assert.deepEqual(
		events.map(([name, payload]) => [name, payload.id, payload.participant]),
		[
			['group.join-request', '12345@g.us', '628222@s.whatsapp.net'],
			['group.member-tag.update', '12345@g.us', '628333@s.whatsapp.net']
		]
	)
})

test('fix2460: a definitive join-request entry emits nothing', async () => {
	for (const extra of definitiveExtras) {
		assert.deepEqual(await notify([requestChild([entry('628222@s.whatsapp.net', extra)])]), [], JSON.stringify(extra))
		assert.deepEqual(
			await notify([requestChild([entry('628222@s.whatsapp.net', extra)], 'membership_approval_request')]),
			[],
			JSON.stringify(extra)
		)
	}
})

test('fix2460: a definitive member-tag entry emits nothing', async () => {
	for (const extra of definitiveExtras) {
		assert.deepEqual(await notify([memberTagChild([entry('628222@s.whatsapp.net', extra)])]), [], JSON.stringify(extra))
	}
})

test('fix2460 contrast: ghost entries emit nothing', async () => {
	assert.deepEqual(await notify([requestChild([node('participant', {})])]), [])
	assert.deepEqual(await notify([memberTagChild([node('participant', {})])]), [])
})

test('fix2460: a lawful entry behind a definitive one still lands', async () => {
	const events = await notify([
		requestChild([entry('628222@s.whatsapp.net', { error: 'not landed' }), entry('628333@s.whatsapp.net')]),
		memberTagChild([entry('628444@s.whatsapp.net', { acknowledged: false }), entry('628555@s.whatsapp.net')])
	])
	assert.deepEqual(
		events.map(([name, payload]) => [name, payload.participant]),
		[
			['group.join-request', '628333@s.whatsapp.net'],
			['group.member-tag.update', '628555@s.whatsapp.net']
		]
	)
})
