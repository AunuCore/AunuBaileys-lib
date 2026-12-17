// fix327-c3-notif-dedupe-devices — batch 3.0.27 items
// 10, 11, 75:
//   item 10 (HB-795 addendum 65): the group-create
//     dedupe keyed on the group id alone, so a second
//     create in one stanza carrying different metadata
//     was swallowed as a duplicate.
//   item 11 (HB-609 addendum 110): the devices parser
//     returned after the first change that yielded
//     devices, losing a second device change in the
//     same stanza.
//   item 75 (HB-609 addendum 116): newsletter settings
//     filled name and description from the first usable
//     text across containers, pairing fields from two
//     different statements and losing the second name.
// Trials fail without the fixes; controls pin the
// duplicate suppression that must stay.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

const GROUP = '120363000000000002@g.us'
const CHANNEL = '120363000000000001@newsletter'
const USER = '6281111111111@s.whatsapp.net'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

class FakePort {
	constructor() {
		this.handlers = new Map()
	}

	sendNode() {}

	async query() {
		throw new Error('no responder')
	}

	onNode(tag, handler) {
		if (!this.handlers.has(tag)) {
			this.handlers.set(tag, new Set())
		}

		this.handlers.get(tag).add(handler)
		return () => this.handlers.get(tag).delete(handler)
	}

	emitNode(tag, incoming) {
		for (const handler of [...(this.handlers.get(tag) ?? [])]) {
			handler(incoming)
		}
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: { id: '628999@s.whatsapp.net' } }
	}
}

const makeNotifications = (options = {}) => {
	const port = new FakePort()
	const bus = new TypedBus()
	const events = []
	for (const name of ['groups.upsert', 'chats.upsert', 'newsletter-settings.update']) {
		bus.on(name, (payload) => events.push({ name, payload }))
	}

	const service = new NotificationsService(port, bus, options)
	service.start()
	return { port, service, events }
}

const createStanza = (subjects) =>
	node(
		'notification',
		{ from: GROUP, id: 'n1', type: 'w:gp2' },
		subjects.map((subject) =>
			node('create', {}, [
				node('group', { id: GROUP, subject, creator: USER, creation: '1700000000' }, [node('participant', { jid: USER, type: 'superadmin' })])
			])
		)
	)

test('item 10: a second create with different metadata emits its own upsert', () => {
	const { port, service, events } = makeNotifications()
	port.emitNode('notification', createStanza(['Alpha', 'Beta']))
	const subjects = events.filter((e) => e.name === 'groups.upsert').map((e) => e.payload.groups[0].subject)
	assert.deepEqual(subjects, ['Alpha', 'Beta'])
	const chatNames = events.filter((e) => e.name === 'chats.upsert').map((e) => e.payload.chats[0].name)
	assert.deepEqual(chatNames, ['Alpha', 'Beta'])
	service.dispose()
})

test('item 10 control: an identical repeated create still dedupes to one upsert', () => {
	const { port, service, events } = makeNotifications()
	port.emitNode('notification', createStanza(['Alpha', 'Alpha']))
	const upserts = events.filter((e) => e.name === 'groups.upsert')
	assert.equal(upserts.length, 1)
	service.dispose()
})

test('item 11: a second device change in one stanza reaches the callback', () => {
	const updates = []
	const { port, service } = makeNotifications({ onDevicesUpdate: (update) => updates.push(update) })
	port.emitNode(
		'notification',
		node('notification', { from: USER, id: 'n2', type: 'devices' }, [
			node('add', {}, [node('device', { jid: '6281111111111:1@s.whatsapp.net' })]),
			node('remove', {}, [node('device', { jid: '6281111111111:2@s.whatsapp.net' })])
		])
	)
	assert.deepEqual(updates, [
		{ user: USER, action: 'add', devices: ['6281111111111:1@s.whatsapp.net'] },
		{ user: USER, action: 'remove', devices: ['6281111111111:2@s.whatsapp.net'] }
	])
	service.dispose()
})

test('item 11 control: an identical repeated device change still dedupes', () => {
	const updates = []
	const { port, service } = makeNotifications({ onDevicesUpdate: (update) => updates.push(update) })
	const change = () => node('add', {}, [node('device', { jid: '6281111111111:1@s.whatsapp.net' })])
	port.emitNode('notification', node('notification', { from: USER, id: 'n3', type: 'devices' }, [change(), change()]))
	assert.equal(updates.length, 1)
	service.dispose()
})

test('item 75: settings fields never pair across containers', () => {
	const { port, service, events } = makeNotifications()
	port.emitNode(
		'notification',
		node('notification', { from: CHANNEL, id: 'n4', type: 'newsletter' }, [
			node('update', {}, [
				node('settings', {}, [node('name', {}, 'Alpha')]),
				node('settings', {}, [node('name', {}, 'Beta'), node('description', {}, 'DescB')])
			])
		])
	)
	const settings = events.filter((e) => e.name === 'newsletter-settings.update').map((e) => e.payload.settings)
	assert.deepEqual(settings, [{ name: 'Alpha' }, { name: 'Beta', description: 'DescB' }])
	service.dispose()
})

test('item 75 control: one container still pairs its own name and description', () => {
	const { port, service, events } = makeNotifications()
	port.emitNode(
		'notification',
		node('notification', { from: CHANNEL, id: 'n5', type: 'newsletter' }, [
			node('update', {}, [node('settings', {}, [node('name', {}, 'Solo'), node('description', {}, 'DescSolo')])])
		])
	)
	const settings = events.filter((e) => e.name === 'newsletter-settings.update').map((e) => e.payload.settings)
	assert.deepEqual(settings, [{ name: 'Solo', description: 'DescSolo' }])
	service.dispose()
})
