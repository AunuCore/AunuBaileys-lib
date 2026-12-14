// fix323-misc-description-delete.test.mjs — batch 3.0.23 G2b item 28:
// HB-912 addendum 11 (description delete states description: null).
// Fully offline against fake ports and in-memory buses.

import assert from 'node:assert/strict'
import test from 'node:test'

import { GroupsService } from '../dist/esm/services/groups.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

function makePort(handler) {
	const queries = []
	const nodeHandlers = new Map()
	return {
		queries,
		nodeHandlers,
		async query(node) {
			queries.push(node)
			return handler(node, queries)
		},
		onNode(tag, handlerFn) {
			nodeHandlers.set(tag, handlerFn)
			return () => {}
		},
		sendNode() {},
		state() {
			return 'open'
		},
		creds() {
			return { me: { id: '628999@s.whatsapp.net', name: 'Me' } }
		},
		signal: {},
		identity: {}
	}
}

function makeBus() {
	const events = []
	return {
		events,
		emit(event, payload) {
			events.push([event, payload])
		},
		on() {
			return () => {}
		}
	}
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 15))

const iqResult = (content) => ({ tag: 'iq', attrs: { type: 'result' }, content })
const groupNode = (id) => ({
	tag: 'group',
	attrs: { id, subject: 'S' },
	content: [
		{ tag: 'participant', attrs: { jid: '628111@s.whatsapp.net' } },
		{ tag: 'description', attrs: { id: 'desc-1' }, content: [{ tag: 'body', attrs: {}, content: 'old body' }] }
	]
})

test('HB-912 addendum 11: updateDescription delete emits description: null, not a bare id', async () => {
	const port = makePort((node) => {
		const childTag = node.content?.[0]?.tag
		return iqResult(childTag === 'query' ? [groupNode('120363000@g.us')] : [])
	})
	const bus = makeBus()
	const svc = new GroupsService(port, bus)
	await svc.updateDescription('120363000@g.us')
	const updates = bus.events.filter(([event]) => event === 'groups.update')
	assert.equal(updates.length, 1)
	assert.equal(updates[0][1].groups[0].description, null)
	assert.ok('description' in updates[0][1].groups[0])
})

test('HB-912 addendum 11: a delete notification emits description: null and wins over a body beside it', async () => {
	const port = makePort(() => iqResult([]))
	const bus = makeBus()
	const svc = new NotificationsService(port, bus)
	svc.start()
	const handler = port.nodeHandlers.get('notification')
	handler({
		tag: 'notification',
		attrs: { type: 'w:gp2', from: '120363000@g.us', id: 'n1' },
		content: [
			{
				tag: 'description',
				attrs: { delete: 'true', id: 'desc-2' },
				content: [{ tag: 'body', attrs: {}, content: 'stale body' }]
			}
		]
	})
	await tick()
	const updates = bus.events.filter(([event]) => event === 'groups.update')
	assert.equal(updates.length, 1)
	assert.equal(updates[0][1].groups[0].description, null)
	assert.equal(updates[0][1].groups[0].descriptionId, 'desc-2')
	svc.dispose()
})

test('HB-912 addendum 11: a plain description notification still emits its body', async () => {
	const port = makePort(() => iqResult([]))
	const bus = makeBus()
	const svc = new NotificationsService(port, bus)
	svc.start()
	const handler = port.nodeHandlers.get('notification')
	handler({
		tag: 'notification',
		attrs: { type: 'w:gp2', from: '120363000@g.us', id: 'n1' },
		content: [{ tag: 'description', attrs: { id: 'desc-3' }, content: [{ tag: 'body', attrs: {}, content: 'fresh body' }] }]
	})
	await tick()
	const updates = bus.events.filter(([event]) => event === 'groups.update')
	assert.equal(updates.length, 1)
	assert.equal(updates[0][1].groups[0].description, 'fresh body')
	svc.dispose()
})
