// fix325-g1-l5-disposed-latch.test.mjs — batch 3.0.25 G1
// item 33 (HB-631 addendum 6): contacts/privacy dispose() was a no-op, presence outbound worked after dispose, and a reentrant notifications dispose did not silence the rest of the stanza
// Trials fail without the fix; controls pin healthy input.


import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'

import { ContactsService } from '../dist/esm/services/contacts.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'
import { PresenceService } from '../dist/esm/services/presence.js'
import { PrivacyService } from '../dist/esm/services/privacy.js'

const USER = '628111@s.whatsapp.net'
const GROUP = '120363000000000111@g.us'
const hasCode = (code) => (err) => err && err.code === code
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const tick = () => new Promise((resolve) => setTimeout(resolve, 10))

test('item 33: contacts refuse queries, patches and emits after dispose', async () => {
	let queries = 0
	let patches = 0
	const patcher = {
		applyPatch: async () => {
			patches += 1
		}
	}
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: async () => {
			queries += 1
			return node('iq', { type: 'result' }, [node('usync', {}, [node('list', {}, [node('user', { jid: USER }, [node('status', {}, 'Halo')])])])])
		}
	}
	const bus = new TypedBus()
	const events = []
	bus.on('contacts.upsert', (payload) => events.push(payload))
	const contacts = new ContactsService(port, bus, patcher)
	await contacts.fetchStatus(USER)
	assert.equal(queries, 1)
	await contacts.addOrEditContact(USER, { fullName: 'Nama' })
	assert.equal(patches, 1)
	assert.equal(events.length, 1)

	contacts.dispose()
	await assert.rejects(() => contacts.fetchStatus(USER), hasCode('service/disposed'))
	await assert.rejects(() => contacts.addOrEditContact(USER, { fullName: 'Nama' }), hasCode('service/disposed'))
	await assert.rejects(() => contacts.removeContact(USER), hasCode('service/disposed'))
	assert.equal(queries, 1, 'no query departs from a disposed service')
	assert.equal(patches, 1, 'no patch departs from a disposed service')
	assert.equal(events.length, 1, 'no emit publishes from a disposed service')

	contacts.start()
	await contacts.fetchStatus(USER)
	assert.equal(queries, 2, 'start() clears the latch')
	contacts.dispose()
})

test('item 33: privacy refuses queries and emits after dispose', async () => {
	let queries = 0
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: async () => {
			queries += 1
			return node('iq', { type: 'result' }, [node('privacy', {}, [node('category', { name: 'last', value: 'all' })])])
		}
	}
	const bus = new TypedBus()
	const events = []
	bus.on('settings.update', (payload) => events.push(payload))
	const privacy = new PrivacyService(port, bus)
	await privacy.setPrivacy('last', 'all')
	assert.equal(queries, 1)
	assert.equal(events.length, 1)

	privacy.dispose()
	await assert.rejects(() => privacy.fetchPrivacySettings(), hasCode('service/disposed'))
	await assert.rejects(() => privacy.setPrivacy('last', 'none'), hasCode('service/disposed'))
	assert.equal(queries, 1)
	assert.equal(events.length, 1)

	privacy.start()
	await privacy.setPrivacy('last', 'contacts')
	assert.equal(events.length, 2, 'start() clears the latch')
	privacy.dispose()
})

test('item 33: presence outbound refuses after dispose but works before the first start', async () => {
	const handlers = new Map()
	const sent = []
	const port = {
		onNode(tag, handler) {
			handlers.set(tag, handler)
			return () => handlers.delete(tag)
		},
		sendNode: (stanza) => { sent.push(stanza) }, // fix2030: void ack; push() number is a refused primitive ack
		creds: () => ({ me: { id: USER } })
	}
	const bus = new TypedBus()
	const events = []
	bus.on('presence.update', (payload) => events.push(payload))
	const presence = new PresenceService(port, bus)
	await presence.sendPresenceUpdate('available')
	assert.equal(sent.length, 1, 'control: sending before the first start stays legal')
	assert.equal(events.length, 1)

	presence.start()
	presence.dispose()
	await assert.rejects(() => presence.sendPresenceUpdate('available'), hasCode('service/disposed'))
	await assert.rejects(() => presence.presenceSubscribe(USER), hasCode('service/disposed'))
	assert.equal(sent.length, 1, 'no stanza departs from a disposed service')
	assert.equal(events.length, 1, 'no self-echo emits from a disposed service')

	presence.start()
	await presence.presenceSubscribe(USER)
	assert.equal(sent.length, 2, 'start() clears the latch')
	presence.dispose()
})

test('item 33: a reentrant notifications dispose silences the rest of the stanza', async () => {
	const handlers = new Map()
	const port = {
		onNode(tag, handler) {
			handlers.set(tag, handler)
			return () => handlers.delete(tag)
		},
		sendNode: () => {}
	}
	const bus = new TypedBus()
	const subjects = []
	let service
	bus.on('groups.update', (payload) => {
		subjects.push(payload.groups[0].subject)
		service.dispose()
	})
	service = new NotificationsService(port, bus)
	service.start()
	handlers.get('notification')?.(
		node('notification', { type: 'w:gp2', from: GROUP, id: 'N1', t: '1700000002' }, [
			node('subject', { subject: 'Pertama' }),
			node('subject', { subject: 'Kedua' })
		])
	)
	await tick()
	assert.deepEqual(subjects, ['Pertama'], 'the second child of the same stanza stays silent after dispose')
})

test('item 33 control: an undisposed notifications stanza emits both children', async () => {
	const handlers = new Map()
	const port = {
		onNode(tag, handler) {
			handlers.set(tag, handler)
			return () => handlers.delete(tag)
		},
		sendNode: () => {}
	}
	const bus = new TypedBus()
	const subjects = []
	bus.on('groups.update', (payload) => subjects.push(payload.groups[0].subject))
	const service = new NotificationsService(port, bus)
	service.start()
	handlers.get('notification')?.(
		node('notification', { type: 'w:gp2', from: GROUP, id: 'N2', t: '1700000002' }, [
			node('subject', { subject: 'Pertama' }),
			node('subject', { subject: 'Kedua' })
		])
	)
	await tick()
	assert.deepEqual(subjects, ['Pertama', 'Kedua'])
	service.dispose()
})
