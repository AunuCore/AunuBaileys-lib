// Follow-up regression tests (HB-529): the NotificationsService must
// subscribe to inbound <notification> stanzas, translate the recorded
// shapes into the declared typed events. It sends no ack of its
// own: the client core acks notification stanzas (HB-1035 add. 1).
// Fully offline, against a fake SessionPort in the domains-test shape.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

// ---- fake SessionPort -------------------------------------------------------

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

class FakePort {
	constructor() {
		this.sent = []
		this.handlers = new Map()
	}

	sendNode(sentNode) {
		this.sent.push(sentNode)
	}

	async query() {
		throw new Error('notifications never query')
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

	handlerCount(tag) {
		return this.handlers.get(tag)?.size ?? 0
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: { id: '628111@s.whatsapp.net', name: 'Tester' }, registrationId: 42 }
	}

	get signal() {
		return undefined
	}

	get identity() {
		return undefined
	}
}

const flush = async () => {
	await new Promise((resolve) => setImmediate(resolve))
	await new Promise((resolve) => setImmediate(resolve))
}

const GROUP = '120363012345678901@g.us'
const ACTOR = '6281111111111@s.whatsapp.net'
const ADDED = '6289999999999@s.whatsapp.net'

// The stanza shape from the run-1432 probe, with the type corrected to
// the wire-verified group notification type 'w:gp2' (HB-565).
const addNotification = () =>
	node(
		'notification',
		{ from: GROUP, id: 'NOTIF-1432-1', t: '1793000000', type: 'w:gp2', participant: ACTOR },
		[node('add', {}, [node('participant', { jid: ADDED })])]
	)

const subjectNotification = () =>
	node('notification', { from: GROUP, id: 'NOTIF-1432-2', t: '1793000060', type: 'w:gp2', participant: ACTOR }, [
		node('subject', { subject: 'Nama Grup Baru' })
	])

const makeService = (options) => {
	const port = new FakePort()
	const bus = new TypedBus()
	const events = []
	for (const name of ['group-participants.update', 'groups.update', 'chats.update', 'group.join-request', 'group.member-tag.update']) {
		bus.on(name, (payload) => events.push({ name, payload }))
	}

	const service = new NotificationsService(port, bus, options)
	service.start()
	return { port, bus, events, service }
}

// HB-1035 add. 1 (F3): the client core owns the notification ack
// and acks after the handlers ran; NotificationsService sends no
// ack of its own, so ack counts below assert 0 where they once
// counted the service's own ack per stanza.
const acksOf = (port) => port.sent.filter((entry) => entry.tag === 'ack')

// ---- tests ------------------------------------------------------------------

test('group add notification emits group-participants.update and the service sends no ack', async () => {
	const { port, events } = makeService()
	port.emitNode('notification', addNotification())
	await flush()
	assert.deepEqual(events, [
		{ name: 'group-participants.update', payload: { id: GROUP, participants: [ADDED], action: 'add', author: ACTOR } }
	])
	const acks = acksOf(port)
	assert.equal(acks.length, 0, 'no service ack; the core owns it')
})

test('group subject notification emits groups.update and the service sends no ack', async () => {
	const { port, events } = makeService()
	port.emitNode('notification', subjectNotification())
	await flush()
	assert.deepEqual(events, [{ name: 'groups.update', payload: { groups: [{ id: GROUP, subject: 'Nama Grup Baru', author: ACTOR }] } }])
	const acks = acksOf(port)
	assert.equal(acks.length, 0, 'no service ack; the core owns it')
})

test('remove/promote/demote children map to their participant actions', async () => {
	const { port, events } = makeService()
	for (const action of ['remove', 'promote', 'demote']) {
		port.emitNode(
			'notification',
			node('notification', { from: GROUP, id: `N-${action}`, type: 'w:gp2' }, [
				node(action, {}, [node('participant', { jid: ADDED }), node('participant', { jid: ACTOR })])
			])
		)
	}

	await flush()
	assert.deepEqual(
		events.map((entry) => entry.payload.action),
		['remove', 'promote', 'demote']
	)
	for (const entry of events) {
		assert.deepEqual(entry.payload.participants, [ADDED, ACTOR])
		assert.equal(entry.payload.id, GROUP)
	}

	assert.equal(acksOf(port).length, 0, 'no service ack; the core owns it')
})

test('join-request and member-tag children emit their declared events', async () => {
	const { port, events } = makeService()
	port.emitNode(
		'notification',
		node('notification', { from: GROUP, id: 'N-req', type: 'w:gp2' }, [
			node('membership_approval_request', {}, [node('participant', { jid: ADDED })])
		])
	)
	port.emitNode(
		'notification',
		node('notification', { from: GROUP, id: 'N-tag', type: 'w:gp2' }, [
			node('member_tag', {}, [node('participant', { jid: ADDED })])
		])
	)
	await flush()
	assert.deepEqual(events, [
		{
			name: 'group.join-request',
			payload: { id: GROUP, participant: ADDED, action: 'membership_approval_request' }
		},
		{ name: 'group.member-tag.update', payload: { id: GROUP, participant: ADDED } }
	])
	assert.equal(acksOf(port).length, 0, 'no service ack; the core owns it')
})

test('chat notification emits chats.update; account_sync dirty mark reaches the callback', async () => {
	const dirty = []
	const { port, events } = makeService({ onAppStateDirty: (collection) => dirty.push(collection) })
	port.emitNode('notification', node('notification', { from: '628222@s.whatsapp.net', id: 'N-chat', type: 'w:chat' }))
	port.emitNode(
		'notification',
		node('notification', { from: '@s.whatsapp.net', id: 'N-sync', type: 'account_sync' }, [
			node('collection', { name: 'regular', type: 'dirty' }),
			node('collection', { name: 'regular_low', type: 'snapshot' })
		])
	)
	await flush()
	assert.deepEqual(events, [{ name: 'chats.update', payload: { chats: [{ id: '628222@s.whatsapp.net' }] } }])
	assert.deepEqual(dirty, ['regular'])
	assert.equal(acksOf(port).length, 0, 'no service ack; the core owns it')
})

test('unknown notification type emits no event and the service sends no ack', async () => {
	const { port, events } = makeService()
	port.emitNode('notification', node('notification', { from: GROUP, id: 'N-unknown', type: 'w:other' }, [node('add', {}, [])]))
	await flush()
	assert.deepEqual(events, [])
	const acks = acksOf(port)
	assert.equal(acks.length, 0, 'no service ack; the core owns it')
})

test('malformed stanzas never throw: bad content is skipped, the service sends no ack (the core owns it)', async () => {
	const { port, events } = makeService()
	// content is a string, not an array of nodes
	port.emitNode('notification', node('notification', { from: GROUP, id: 'N-bad-1', type: 'w:gp2' }, 'garbage'))
	// participant child without a jid, and a non-node entry in content
	port.emitNode(
		'notification',
		node('notification', { from: GROUP, id: 'N-bad-2', type: 'w:gp2' }, [
			node('add', {}, [node('participant', {}), 'noise', node('participant', { jid: 42 })])
		])
	)
	// no from/id at all: nothing the core could ack, still no throw
	port.emitNode('notification', node('notification', {}, [node('add', {}, [])]))
	await flush()
	// HB-1035 add. 1 (F3): malformed or not, the service sends no
	// ack; the client core acks what it can name (from+id).
	assert.deepEqual(acksOf(port), [])
	// HB-682 add. 1: an add with no usable participant jids names
	// nobody, so it emits nothing either.
	assert.deepEqual(events, [])
})

test('after dispose the subscription is gone and notifications are no longer handled', async () => {
	const { port, events, service } = makeService()
	assert.equal(port.handlerCount('notification'), 1)
	service.dispose()
	assert.equal(port.handlerCount('notification'), 0)
	port.emitNode('notification', addNotification())
	await flush()
	assert.deepEqual(events, [])
	assert.deepEqual(acksOf(port), [])
})
