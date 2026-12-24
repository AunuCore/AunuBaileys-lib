// fix2226 (HB-672 addendum 11): definitive material in the
// pre-key, picture, and newsletter notification branches
// still stated its fact — a low count beside a refusal, a
// picture set beside one, a view count beside one. Each
// now states nothing, like the unreadable shape beside it.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { NotificationsService, lowPreKeyCountFromNotification } from '../dist/esm/services/notifications.js'

const tick = () => new Promise((resolve) => setTimeout(resolve, 10))
const node = (tag, attrs = {}, content, extra = {}) => ({
	tag,
	attrs,
	...(content !== undefined ? { content } : {}),
	...extra
})

const notify = async ({ from, type, children }) => {
	const bus = new TypedBus()
	const events = []
	for (const name of ['contacts.update', 'groups.update', 'newsletter.view']) {
		bus.on(name, (payload) => events.push([name, payload]))
	}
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
	handler(node('notification', { from, id: 'N1', type }, children))
	await tick()
	service.dispose()
	return events
}

const countNode = (extra = {}) => node('count', { value: '3' }, undefined, extra)
const encryptNode = (children, extra = {}) => node('notification', { from: 's.whatsapp.net', id: 'N1', type: 'encrypt' }, children, extra)

test('fix2226 control: a lawful low count, picture set, and view state their facts', async () => {
	assert.equal(lowPreKeyCountFromNotification(encryptNode([countNode()]), 's.whatsapp.net'), 3)
	const picture = await notify({
		from: '111@g.us',
		type: 'picture',
		children: [node('set', { id: 'pic1' })]
	})
	assert.deepEqual(
		picture.map(([name]) => name),
		['contacts.update', 'groups.update']
	)
	const view = await notify({
		from: '12345@newsletter',
		type: 'newsletter',
		children: [node('view', {}, '42')]
	})
	assert.deepEqual(view, [['newsletter.view', { jid: '12345@newsletter', count: 42 }]])
})

test('fix2226: definitive pre-key material states no count', () => {
	assert.equal(lowPreKeyCountFromNotification(encryptNode([countNode()], { error: 'failed' }), 's.whatsapp.net'), undefined)
	assert.equal(
		lowPreKeyCountFromNotification(encryptNode([countNode()], { acknowledged: false }), 's.whatsapp.net'),
		undefined
	)
	assert.equal(lowPreKeyCountFromNotification(encryptNode([countNode({ error: 'failed' })]), 's.whatsapp.net'), undefined)
	assert.equal(
		lowPreKeyCountFromNotification(encryptNode([countNode({ acknowledged: false })]), 's.whatsapp.net'),
		undefined
	)
	const content = [countNode()]
	content.error = 'failed'
	assert.equal(lowPreKeyCountFromNotification(encryptNode(content), 's.whatsapp.net'), undefined)
})

test('fix2226 contrast: a non-low count and an error-only count state nothing', () => {
	assert.equal(
		lowPreKeyCountFromNotification(encryptNode([node('count', { value: '10' })]), 's.whatsapp.net'),
		undefined
	)
	assert.equal(
		lowPreKeyCountFromNotification(encryptNode([node('count', {}, undefined, { error: 'failed' })]), 's.whatsapp.net'),
		undefined
	)
})

test('fix2226: a definitive picture set emits no picture change', async () => {
	for (const extra of [{ error: 'failed' }, { acknowledged: false }]) {
		const events = await notify({
			from: '111@g.us',
			type: 'picture',
			children: [node('set', { id: 'pic1' }, undefined, extra)]
		})
		assert.deepEqual(events, [], JSON.stringify(extra))
	}
})

test('fix2226: a definitive newsletter view emits no view count', async () => {
	for (const extra of [{ error: 'failed' }, { acknowledged: false }]) {
		const events = await notify({
			from: '12345@newsletter',
			type: 'newsletter',
			children: [node('view', {}, '42', extra)]
		})
		assert.deepEqual(events, [], JSON.stringify(extra))
	}
})

test('fix2226: lawful material behind a definitive statement still lands', async () => {
	assert.equal(
		lowPreKeyCountFromNotification(encryptNode([countNode({ error: 'failed' }), countNode()]), 's.whatsapp.net'),
		3
	)
	const picture = await notify({
		from: '111@g.us',
		type: 'picture',
		children: [node('set', { id: 'pic1' }, undefined, { error: 'failed' }), node('delete', {})]
	})
	assert.deepEqual(picture, [
		['contacts.update', { contacts: [{ id: '111@g.us', imgUrl: 'removed' }] }]
	])
	const view = await notify({
		from: '12345@newsletter',
		type: 'newsletter',
		children: [node('view', {}, '42', { acknowledged: false }), node('view', {}, '42')]
	})
	assert.deepEqual(view, [['newsletter.view', { jid: '12345@newsletter', count: 42 }]])
})
