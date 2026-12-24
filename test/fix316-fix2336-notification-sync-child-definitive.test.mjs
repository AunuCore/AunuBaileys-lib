// fix2336 (HB-657 addendum 14): an account_sync or
// server_sync child (collection, disappearing_mode,
// blocklist, or a blocklist item) carrying a definitive
// refusal field beside lawful material still fired its
// callback/emit, unlike the group/picture/newsletter/
// devices children. It now skips like an unrecorded child.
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

const notify = async (type, children) => {
	const bus = new TypedBus()
	const seen = { dirty: [], disappearing: [], events: [] }
	bus.on('blocklist.update', (payload) => seen.events.push(['blocklist.update', payload]))
	bus.on('creds.update', (payload) => seen.events.push(['creds.update', payload]))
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
		onAppStateDirty: (name) => seen.dirty.push(name),
		onDisappearingMode: (duration, t) => seen.disappearing.push([duration, t])
	})
	service.start()
	handler(node('notification', { from: 's.whatsapp.net', id: 'N1', type }, children))
	await tick()
	service.dispose()
	return seen
}

const collectionChild = (extra = {}) => node('collection', { type: 'dirty', name: 'regular' }, undefined, extra)
const disappearingChild = (extra = {}) => node('disappearing_mode', { duration: '86400', t: '1700000000' }, undefined, extra)
const blocklistChild = (extra = {}, itemExtra = {}) =>
	node('blocklist', {}, [node('item', { jid: '628222@s.whatsapp.net', action: 'block' }, undefined, itemExtra)], extra)

const empty = { dirty: [], disappearing: [], events: [] }

test('fix2336 control: lawful sync children fire their callbacks and emits', async () => {
	const account = await notify('account_sync', [collectionChild(), disappearingChild(), blocklistChild()])
	assert.deepEqual(account.dirty, ['regular'])
	assert.deepEqual(account.disappearing, [[86400, 1700000000]])
	assert.deepEqual(account.events, [
		['creds.update', { changed: ['defaultDisappearingMode'] }],
		['blocklist.update', { blocklist: ['628222@s.whatsapp.net'], action: 'block' }]
	])
	const server = await notify('server_sync', [node('collection', { name: 'regular' })])
	assert.deepEqual(server.dirty, ['regular'])
})

test('fix2336: a definitive sync child or blocklist item states nothing', async () => {
	for (const extra of [{ error: 'not landed' }, { acknowledged: false }, { errors: ['not landed'] }]) {
		assert.deepEqual(await notify('account_sync', [collectionChild(extra)]), empty, JSON.stringify(extra))
		assert.deepEqual(await notify('account_sync', [disappearingChild(extra)]), empty, JSON.stringify(extra))
		assert.deepEqual(await notify('account_sync', [blocklistChild(extra)]), empty, JSON.stringify(extra))
		assert.deepEqual(await notify('account_sync', [blocklistChild({}, extra)]), empty, JSON.stringify(extra))
		assert.deepEqual(await notify('server_sync', [node('collection', { name: 'regular' }, undefined, extra)]), empty, JSON.stringify(extra))
	}
})

test('fix2336 contrast: an unrecorded sync child states nothing', async () => {
	assert.deepEqual(await notify('account_sync', [node('error', {}, undefined, { error: 'not landed' })]), empty)
})

test('fix2336: a lawful child behind a definitive one still lands', async () => {
	const seen = await notify('account_sync', [collectionChild({ error: 'not landed' }), collectionChild()])
	assert.deepEqual(seen.dirty, ['regular'])
})
