// fix2461 (HB-657 addendum 19): the inner material of a
// group notification — a description <body> or a
// membership_approval_mode <group_join> — carrying a
// definitive refusal field beside its lawful text/state
// still emitted groups.update, although the top child was
// already judged (fix2184). The inner node now skips like
// an unrecorded one. Fully offline.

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
	bus.on('groups.update', (payload) => events.push(payload))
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

const descriptionChild = (bodies, attrs = {}) => node('description', attrs, bodies)
const body = (text, extra = {}) => node('body', {}, text, extra)
const approvalChild = (joins) => node('membership_approval_mode', {}, joins)
const groupJoin = (state, extra = {}) => node('group_join', { state }, undefined, extra)
const definitiveExtras = [{ error: 'not landed' }, { acknowledged: false }, { errors: ['not landed'] }]

test('fix2461 control: lawful body and group_join emit groups.update', async () => {
	const events = await notify([descriptionChild([body('hello')]), approvalChild([groupJoin('on')])])
	assert.deepEqual(
		events.map((event) => event.groups[0]),
		[
			{ id: '12345@g.us', description: 'hello' },
			{ id: '12345@g.us', joinApprovalMode: true }
		]
	)
})

test('fix2461: a definitive description body emits nothing', async () => {
	for (const extra of definitiveExtras) {
		assert.deepEqual(await notify([descriptionChild([body('hello', extra)])]), [], JSON.stringify(extra))
	}
})

test('fix2461: a definitive group_join emits nothing', async () => {
	for (const extra of definitiveExtras) {
		assert.deepEqual(await notify([approvalChild([groupJoin('on', extra)])]), [], JSON.stringify(extra))
	}
})

test('fix2461 contrast: ghost body and ghost group_join emit nothing', async () => {
	assert.deepEqual(await notify([descriptionChild([body('   ')])]), [])
	assert.deepEqual(await notify([approvalChild([groupJoin('maybe')])]), [])
	assert.deepEqual(await notify([approvalChild([])]), [])
})

test('fix2461: lawful inner material behind a definitive one still lands', async () => {
	const events = await notify([
		descriptionChild([body('refused', { error: 'not landed' }), body('lawful')]),
		approvalChild([groupJoin('on', { acknowledged: false }), groupJoin('off')])
	])
	assert.deepEqual(
		events.map((event) => event.groups[0]),
		[
			{ id: '12345@g.us', description: 'lawful' },
			{ id: '12345@g.us', joinApprovalMode: false }
		]
	)
})

test('fix2461: a skipped body leaves the lawful desc attribute fallback', async () => {
	const events = await notify([descriptionChild([body('refused', { error: 'not landed' })], { desc: 'fallback' })])
	assert.deepEqual(
		events.map((event) => event.groups[0]),
		[{ id: '12345@g.us', description: 'fallback' }]
	)
})
