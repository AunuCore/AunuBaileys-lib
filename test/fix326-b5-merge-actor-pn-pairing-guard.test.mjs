// fix326-b5-merge-actor-pn-pairing-guard.test.mjs — batch 3.0.26 B5
// item 23 (HB-849 addendum 31): the notification actor and the
// cache merge judged PN forms by domain alone — a PN form in
// the author's own PN class naming a different userpart stored
// a ghost pairing the parser omits. Trials fail without the
// fix; controls pin the legitimate LID pairing and the
// same-userpart hosted form.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { GroupsService } from '../dist/esm/services/groups.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

const GROUP = '120363000000000111@g.us'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const tick = () => new Promise((resolve) => setTimeout(resolve, 10))

const groupNode = (attrs = {}, children = []) =>
	node('group', { id: '120363000000000111', subject: 'Grup Uji', creator: '111@s.whatsapp.net', creation: '1700000000', size: '1', ...attrs }, [
		node('participant', { jid: '111@s.whatsapp.net', type: 'superadmin' }),
		...children
	])

const makeGroups = (attrs, children) => {
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: async () => node('iq', { type: 'result' }, [groupNode(attrs, children)])
	}
	const bus = new TypedBus()
	const groups = new GroupsService(port, bus)
	return { groups, bus }
}

test('item 23: a subject update whose actor PN names someone else stores no pairing', async () => {
	const { groups, bus } = makeGroups()
	await groups.getGroupMetadata(GROUP)
	bus.emit('groups.update', {
		groups: [{ id: GROUP, subject: 'Baru', author: '628111@s.whatsapp.net', authorPn: '628222@s.whatsapp.net' }]
	})
	const merged = await groups.getGroupMetadata(GROUP)
	assert.equal(merged.subject, 'Baru')
	assert.equal(merged.subjectAuthor, '628111@s.whatsapp.net')
	assert.equal(merged.subjectAuthorPn, undefined, 'the ghost PN pairing is omitted like the parser omits it')
	groups.dispose()
})

test('item 23: a Pn-only update is judged against the cached author', async () => {
	const { groups, bus } = makeGroups({ s_o: '628111@s.whatsapp.net', s_t: '1700000100' })
	const fetched = await groups.getGroupMetadata(GROUP)
	assert.equal(fetched.subjectAuthor, '628111@s.whatsapp.net')
	bus.emit('groups.update', { groups: [{ id: GROUP, subjectAuthorPn: '628333@s.whatsapp.net' }] })
	const merged = await groups.getGroupMetadata(GROUP)
	assert.equal(merged.subjectAuthorPn, undefined, 'a Pn naming a stranger does not attach to the cached author')
	bus.emit('groups.update', { groups: [{ id: GROUP, subjectAuthorPn: '628111@s.whatsapp.net' }] })
	const paired = await groups.getGroupMetadata(GROUP)
	assert.equal(paired.subjectAuthorPn, '628111@s.whatsapp.net', 'control: the author own PN form pairs')
	groups.dispose()
})

test('item 23: an owner PN naming someone else does not attach to the cached owner', async () => {
	const { groups, bus } = makeGroups()
	await groups.getGroupMetadata(GROUP)
	bus.emit('groups.update', { groups: [{ id: GROUP, ownerPn: '628222@s.whatsapp.net' }] })
	const merged = await groups.getGroupMetadata(GROUP)
	assert.equal(merged.owner, '111@s.whatsapp.net')
	assert.equal(merged.ownerPn, undefined, 'the ghost owner pairing is omitted')
	bus.emit('groups.update', { groups: [{ id: GROUP, ownerPn: '111@s.whatsapp.net' }] })
	const paired = await groups.getGroupMetadata(GROUP)
	assert.equal(paired.ownerPn, '111@s.whatsapp.net', 'control: the owner own PN form pairs')
	groups.dispose()
})

test('item 23 control: a LID actor keeps its legitimate PN pairing through the merge', async () => {
	const { groups, bus } = makeGroups()
	await groups.getGroupMetadata(GROUP)
	bus.emit('groups.update', {
		groups: [{ id: GROUP, subject: 'Baru', author: '111@lid', authorPn: '628111@s.whatsapp.net' }]
	})
	const merged = await groups.getGroupMetadata(GROUP)
	assert.equal(merged.subjectAuthor, '111@lid')
	assert.equal(merged.subjectAuthorPn, '628111@s.whatsapp.net', 'the cross-class pairing stands')
	groups.dispose()
})

const makeNotifications = () => {
	const handlers = new Map()
	const port = {
		onNode(tag, handler) {
			handlers.set(tag, handler)
			return () => handlers.delete(tag)
		},
		sendNode: () => {}
	}
	const bus = new TypedBus()
	const events = []
	bus.on('groups.update', (payload) => events.push(payload))
	const service = new NotificationsService(port, bus)
	service.start()
	const emit = async (stanza) => {
		handlers.get('notification')?.(stanza)
		await tick()
	}
	return { service, events, emit }
}

const subjectNotification = (attrs) =>
	node('notification', { type: 'w:gp2', from: GROUP, id: 'N1', t: '1700000002', ...attrs }, [node('subject', { subject: 'Subjek' })])

test('item 23: the notification actor PN naming someone else is omitted from the event', async () => {
	const { service, events, emit } = makeNotifications()
	await emit(subjectNotification({ participant: '628111@s.whatsapp.net', participant_pn: '628222@s.whatsapp.net' }))
	assert.equal(events.length, 1)
	assert.equal(events[0].groups[0].author, '628111@s.whatsapp.net')
	assert.equal(events[0].groups[0].authorPn, undefined, 'the ghost actor pairing never reaches the host')
	service.dispose()
})

test('item 23 control: LID and hosted actor pairings stand on the notification event', async () => {
	const { service, events, emit } = makeNotifications()
	await emit(subjectNotification({ participant: '111@lid', participant_pn: '628111@s.whatsapp.net' }))
	assert.equal(events[0].groups[0].authorPn, '628111@s.whatsapp.net', 'the LID pairing stands')
	await emit(subjectNotification({ participant: '628111@hosted', participant_pn: '628111@s.whatsapp.net' }))
	assert.equal(events[1].groups[0].authorPn, '628111@s.whatsapp.net', 'the hosted same-userpart pairing stands')
	service.dispose()
})
