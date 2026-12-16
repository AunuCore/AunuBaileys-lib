// Fix-All 3.0.1 regression tests.
// HB-565: the group notification type on the wire is 'w:gp2'; stanzas
// carrying it must produce the same events as the group surface has
// always declared. (The ack is the client core's since HB-1035
// add. 1; the service sends none — see the acksOf note below.)
// HB-551: group setting-change children (announcement, locked,
// ephemeral, member_add_mode, membership_approval_mode and their
// negations) must emit groups.update with the existing update shape
// instead of being silently dropped.
// Fully offline, against a fake SessionPort.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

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

const makeService = () => {
	const port = new FakePort()
	const bus = new TypedBus()
	const events = []
	for (const name of ['group-participants.update', 'groups.update', 'group.join-request']) {
		bus.on(name, (payload) => events.push({ name, payload }))
	}

	const service = new NotificationsService(port, bus)
	service.start()
	return { port, events, service }
}

// HB-1035 add. 1 (F3): the client core owns the notification ack
// and acks after the handlers ran; NotificationsService sends no
// ack of its own, so ack counts below assert 0 where they once
// counted the service's own ack per stanza.
const acksOf = (port) => port.sent.filter((entry) => entry.tag === 'ack')

const gp2 = (id, children) =>
	node('notification', { from: GROUP, id, t: '1793000000', type: 'w:gp2', participant: ACTOR }, children)

// ---- HB-565 -----------------------------------------------------------------

test('HB-565: w:gp2 add notification emits group-participants.update and the service sends no ack', async () => {
	const { port, events } = makeService()
	port.emitNode('notification', gp2('F301-add', [node('add', {}, [node('participant', { jid: ADDED })])]))
	await flush()
	assert.deepEqual(events, [
		{ name: 'group-participants.update', payload: { id: GROUP, participants: [ADDED], action: 'add', author: ACTOR } }
	])
	const acks = acksOf(port)
	assert.equal(acks.length, 0, 'no service ack; the core owns it')
})

test('HB-565: w:gp2 subject notification emits groups.update', async () => {
	const { port, events } = makeService()
	port.emitNode('notification', gp2('F301-subject', [node('subject', { subject: 'Nama Grup Baru' })]))
	await flush()
	assert.deepEqual(events, [{ name: 'groups.update', payload: { groups: [{ id: GROUP, subject: 'Nama Grup Baru', author: ACTOR }] } }])
	assert.equal(acksOf(port).length, 0, 'no service ack; the core owns it')
})

// ---- HB-551 -----------------------------------------------------------------

test('HB-551: announcement / not_announcement emit groups.update with announce', async () => {
	const { port, events } = makeService()
	port.emitNode('notification', gp2('F301-ann-on', [node('announcement', {})]))
	port.emitNode('notification', gp2('F301-ann-off', [node('not_announcement', {})]))
	await flush()
	assert.deepEqual(events, [
		{ name: 'groups.update', payload: { groups: [{ id: GROUP, announce: true, author: ACTOR }] } },
		{ name: 'groups.update', payload: { groups: [{ id: GROUP, announce: false, author: ACTOR }] } }
	])
	assert.equal(acksOf(port).length, 0, 'no service ack; the core owns it')
})

test('HB-551: locked / unlocked emit groups.update with restrict', async () => {
	const { port, events } = makeService()
	port.emitNode('notification', gp2('F301-lock-on', [node('locked', {})]))
	port.emitNode('notification', gp2('F301-lock-off', [node('unlocked', {})]))
	await flush()
	assert.deepEqual(events, [
		{ name: 'groups.update', payload: { groups: [{ id: GROUP, restrict: true, author: ACTOR }] } },
		{ name: 'groups.update', payload: { groups: [{ id: GROUP, restrict: false, author: ACTOR }] } }
	])
	assert.equal(acksOf(port).length, 0, 'no service ack; the core owns it')
})

test('HB-551: ephemeral / not_ephemeral emit groups.update with ephemeralDuration', async () => {
	const { port, events } = makeService()
	port.emitNode('notification', gp2('F301-eph-on', [node('ephemeral', { expiration: '604800' })]))
	port.emitNode('notification', gp2('F301-eph-off', [node('not_ephemeral', {})]))
	await flush()
	assert.deepEqual(events, [
		{ name: 'groups.update', payload: { groups: [{ id: GROUP, ephemeralDuration: 604800, author: ACTOR }] } },
		{ name: 'groups.update', payload: { groups: [{ id: GROUP, ephemeralDuration: 0, author: ACTOR }] } }
	])
	assert.equal(acksOf(port).length, 0, 'no service ack; the core owns it')
})

test('HB-551: member_add_mode emits groups.update with memberAddMode', async () => {
	const { port, events } = makeService()
	port.emitNode('notification', gp2('F301-mam-all', [node('member_add_mode', {}, 'all_member_add')]))
	port.emitNode('notification', gp2('F301-mam-admin', [node('member_add_mode', {}, 'admin_add')]))
	await flush()
	assert.deepEqual(events, [
		{ name: 'groups.update', payload: { groups: [{ id: GROUP, memberAddMode: 'all_member', author: ACTOR }] } },
		{ name: 'groups.update', payload: { groups: [{ id: GROUP, memberAddMode: 'admin', author: ACTOR }] } }
	])
	assert.equal(acksOf(port).length, 0, 'no service ack; the core owns it')
})

test('HB-551: membership_approval_mode emits groups.update with joinApprovalMode', async () => {
	const { port, events } = makeService()
	port.emitNode(
		'notification',
		gp2('F301-jam-on', [node('membership_approval_mode', {}, [node('group_join', { state: 'on' })])])
	)
	port.emitNode(
		'notification',
		gp2('F301-jam-off', [node('membership_approval_mode', {}, [node('group_join', { state: 'off' })])])
	)
	await flush()
	assert.deepEqual(events, [
		{ name: 'groups.update', payload: { groups: [{ id: GROUP, joinApprovalMode: true, author: ACTOR }] } },
		{ name: 'groups.update', payload: { groups: [{ id: GROUP, joinApprovalMode: false, author: ACTOR }] } }
	])
	assert.equal(acksOf(port).length, 0, 'no service ack; the core owns it')
})
