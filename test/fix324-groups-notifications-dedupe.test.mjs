// fix324-groups-notifications-dedupe.test.mjs — batch
// 3.0.24 items 56/57/94/97 (HB-672 addendum 8, HB-795
// addendum 51, HB-899 addendum 16, HB-1018 addendum 96):
// picture set,set reported the first pictureId, duplicate
// group action children in one stanza emitted twice, a
// pre-read .then on the unsubscribe wedged restart, and
// peer display text carried C0/bidi controls verbatim.
// Trials fail without the fix; controls pin healthy input.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

const GROUP = '120363000000000111@g.us'
const USER = '628111@s.whatsapp.net'
const USER2 = '628222@s.whatsapp.net'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const tick = () => new Promise((resolve) => setTimeout(resolve, 10))

const makeService = () => {
	const handlers = new Map()
	const port = {
		handlers,
		onNode(tag, handler) {
			handlers.set(tag, handler)
			return () => handlers.delete(tag)
		},
		sendNode: () => {}
	}
	const bus = new TypedBus()
	const events = { groups: [], contacts: [], participants: [] }
	bus.on('groups.update', (payload) => events.groups.push(payload))
	bus.on('contacts.update', (payload) => events.contacts.push(payload))
	bus.on('group-participants.update', (payload) => events.participants.push(payload))
	const service = new NotificationsService(port, bus)
	service.start()
	const emit = async (stanza) => {
		handlers.get('notification')?.(stanza)
		await tick()
	}
	return { service, port, events, emit }
}

const groupNotification = (children, attrs = {}) =>
	node('notification', { type: 'w:gp2', from: GROUP, id: 'N1', t: '1700000002', ...attrs }, children)

const addChild = (jid) => node('add', {}, [node('participant', { jid })])
const subjectChild = (subject) => node('subject', { subject })
const descriptionChild = (text) => node('description', {}, [node('body', {}, text)])

test('item 56: picture set,set reports the last picture id', async () => {
	const { service, events, emit } = makeService()
	await emit(
		node('notification', { type: 'picture', from: GROUP, id: 'P1' }, [
			node('set', { id: 'pic1' }),
			node('set', { id: 'pic2' })
		])
	)
	assert.equal(events.groups.length, 1)
	assert.equal(events.groups[0].groups[0].pictureId, 'pic2')
	service.dispose()
})

test('item 56: an id-less last set states the change without a stale id', async () => {
	const { service, events, emit } = makeService()
	await emit(
		node('notification', { type: 'picture', from: GROUP, id: 'P2' }, [
			node('set', { id: 'pic1' }),
			node('set', {})
		])
	)
	assert.equal(events.contacts.length, 1, 'the change still states')
	assert.equal(events.groups.length, 0, 'no groups.update carries the superseded pic1')
	service.dispose()
})

test('item 57: duplicate add children in one stanza emit once', async () => {
	const { service, events, emit } = makeService()
	await emit(groupNotification([addChild(USER), addChild(USER)]))
	assert.equal(events.participants.length, 1)
	assert.deepEqual(events.participants[0].participants, [USER])
	service.dispose()
})

test('item 57: disjoint add children still emit separately', async () => {
	const { service, events, emit } = makeService()
	await emit(groupNotification([addChild(USER), addChild(USER2)]))
	assert.equal(events.participants.length, 2, 'control: distinct participants are distinct statements')
	service.dispose()
})

test('item 57: duplicate subject children emit once', async () => {
	const { service, events, emit } = makeService()
	await emit(groupNotification([subjectChild('Subjek baru'), subjectChild('Subjek baru')]))
	assert.equal(events.groups.length, 1)
	service.dispose()
})

test('item 97: display text with bidi overrides or C0 controls is not emitted', async () => {
	const { service, events, emit } = makeService()
	await emit(groupNotification([subjectChild('Subjek \u202E jahat')]))
	assert.equal(events.groups.length, 0, 'bidi override subject refuses')
	await emit(groupNotification([subjectChild('Subjek\u0007berdering')]))
	assert.equal(events.groups.length, 0, 'C0 control subject refuses')
	await emit(groupNotification([subjectChild('Subjek bersih')]))
	assert.equal(events.groups.length, 1, 'control: clean subject emits')
	await emit(groupNotification([descriptionChild('Baris satu\nBaris dua')]))
	assert.equal(events.groups.length, 2, 'control: multiline description stays legal')
	service.dispose()
})

test('item 94: a then-getter-throwing unsubscribe cannot wedge dispose or restart', async () => {
	const handlers = new Map()
	const port = {
		onNode(tag, handler) {
			handlers.set(tag, handler)
			return () => {
				const evil = {}
				Object.defineProperty(evil, 'then', {
					get() {
						throw new Error('then boom')
					}
				})
				return evil
			}
		},
		sendNode: () => {}
	}
	const bus = new TypedBus()
	const events = []
	bus.on('groups.update', (payload) => events.push(payload))
	const service = new NotificationsService(port, bus)
	service.start()
	service.dispose()
	service.start()
	handlers.get('notification')?.(groupNotification([subjectChild('Sesudah restart')]))
	await tick()
	assert.equal(events.length, 1, 'restart subscribes and processes exactly once')
	service.dispose()
})

test('item 94 control: a healthy lifecycle subscribes once', async () => {
	const { service, events, emit } = makeService()
	await emit(groupNotification([subjectChild('Kontrol')]))
	assert.equal(events.groups.length, 1)
	service.dispose()
})
