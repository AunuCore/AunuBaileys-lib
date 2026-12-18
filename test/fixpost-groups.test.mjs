// Fix-post regression tests for the groups / notifications / presence /
// contacts batch:
// - HB-584: notifications must not fabricate joinApprovalMode /
//   ephemeralDuration when the wire attributes are absent.
// - HB-568: a <leave> group notification child must emit
//   group-participants.update like the other participant actions.
// - HB-607: participant ids resolve jid -> phone_number (normalised to
//   a phone JID) -> lid, in notifications and in parseGroupNode.
// - HB-585: a partial thread_metadata must not kill flat newsletter
//   fields.
// - HB-586: a <presence> stanza without a type attribute is the wire
//   default shape and means available.
// - HB-587: a group chatstate attributes typing to its participant.
// - HB-588: chatModify applies every key of a multi-key modification.
// - HB-589: toggleEphemeral / joinApprovalMode / memberAddMode emit
//   groups.update like their sibling setting methods.
// - HB-590: participantsUpdate with an empty list rejects with
//   service/invalid-request instead of resolving silently.
// - HB-591: onWhatsApp reports numbers the server never answered with
//   an explicit unverified entry instead of dropping them.
// Fully offline, against fake SessionPorts.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ChatsService } from '../dist/esm/services/chats.js'
import { ContactsService } from '../dist/esm/services/contacts.js'
import { GroupsService, parseGroupNode } from '../dist/esm/services/groups.js'
import { parseNewsletterMetadata } from '../dist/esm/services/newsletter.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'
import { PresenceService } from '../dist/esm/services/presence.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const iqResult = (content) => node('iq', { type: 'result' }, content)

class FakePort {
	constructor() {
		this.sent = []
		this.queries = []
		this.handlers = new Map()
		this.responder = null
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
	}

	sendNode(sentNode) {
		this.sent.push(sentNode)
	}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		if (!this.responder) {
			throw new Error('fake port has no responder configured')
		}

		return this.responder(queriedNode)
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
		return { me: this.me, registrationId: 42 }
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

// ---- notifications ----------------------------------------------------------

const makeNotifications = () => {
	const port = new FakePort()
	const bus = new TypedBus()
	const events = []
	for (const name of ['group-participants.update', 'groups.update', 'group.join-request', 'group.member-tag.update']) {
		bus.on(name, (payload) => events.push({ name, payload }))
	}

	const service = new NotificationsService(port, bus)
	service.start()
	return { port, events }
}

const gp2 = (id, children) =>
	node('notification', { from: GROUP, id, t: '1793000000', type: 'w:gp2', participant: ACTOR }, children)

test('HB-584: membership_approval_mode without a group_join state emits no fabricated joinApprovalMode', async () => {
	const { port, events } = makeNotifications()
	port.emitNode('notification', gp2('FP-jam-missing', [node('membership_approval_mode', {}, [])]))
	port.emitNode('notification', gp2('FP-jam-nostate', [node('membership_approval_mode', {}, [node('group_join', {})])]))
	await flush()
	assert.deepEqual(events, [], 'an absent state must produce no setting value at all, not a fabricated true')
	// HB-1035 add. 1 (F3): the client core owns the notification
	// ack; the service sends none, so this count is 0.
	assert.equal(port.sent.filter((entry) => entry.tag === 'ack').length, 0, 'no service ack; the core owns it')
})

test('HB-584 control: membership_approval_mode with an explicit state still emits it', async () => {
	const { port, events } = makeNotifications()
	port.emitNode('notification', gp2('FP-jam-on', [node('membership_approval_mode', {}, [node('group_join', { state: 'on' })])]))
	port.emitNode('notification', gp2('FP-jam-off', [node('membership_approval_mode', {}, [node('group_join', { state: 'off' })])]))
	await flush()
	assert.deepEqual(events, [
		{ name: 'groups.update', payload: { groups: [{ id: GROUP, joinApprovalMode: true, author: ACTOR }] } },
		{ name: 'groups.update', payload: { groups: [{ id: GROUP, joinApprovalMode: false, author: ACTOR }] } }
	])
})

test('HB-584: ephemeral without an expiration emits no fabricated ephemeralDuration', async () => {
	const { port, events } = makeNotifications()
	port.emitNode('notification', gp2('FP-eph-missing', [node('ephemeral', {})]))
	await flush()
	assert.deepEqual(events, [], 'an absent expiration must not be reported as duration 0 (ephemeral off)')
})

test('HB-584 control: ephemeral with an expiration and not_ephemeral still emit', async () => {
	const { port, events } = makeNotifications()
	port.emitNode('notification', gp2('FP-eph-on', [node('ephemeral', { expiration: '86400' })]))
	port.emitNode('notification', gp2('FP-eph-off', [node('not_ephemeral', {})]))
	await flush()
	assert.deepEqual(events, [
		{ name: 'groups.update', payload: { groups: [{ id: GROUP, ephemeralDuration: 86400, author: ACTOR }] } },
		{ name: 'groups.update', payload: { groups: [{ id: GROUP, ephemeralDuration: 0, author: ACTOR }] } }
	])
})

test('HB-568: a leave notification emits group-participants.update with action leave', async () => {
	const { port, events } = makeNotifications()
	const leaver = '6282222222222@s.whatsapp.net'
	const leaver2 = '6283333333333@s.whatsapp.net'
	port.emitNode('notification', gp2('FP-leave', [node('leave', {}, [node('participant', { jid: leaver }), node('participant', { jid: leaver2 })])]))
	await flush()
	assert.deepEqual(events, [
		{ name: 'group-participants.update', payload: { id: GROUP, participants: [leaver, leaver2], action: 'leave', author: ACTOR } }
	])
	assert.equal(port.sent.filter((entry) => entry.tag === 'ack').length, 0, 'no service ack; the core owns it')
})

test('HB-607: participant actions resolve lid-only and phone_number-only participants', async () => {
	const { port, events } = makeNotifications()
	port.emitNode('notification', gp2('FP-add-lid', [node('add', {}, [node('participant', { lid: '998877@lid' })])]))
	port.emitNode('notification', gp2('FP-add-phone', [node('add', {}, [node('participant', { phone_number: '6284444444444' })])]))
	port.emitNode('notification', gp2('FP-remove-phone', [node('remove', {}, [node('participant', { phone_number: '+6285555555555' })])]))
	await flush()
	assert.deepEqual(events, [
		{ name: 'group-participants.update', payload: { id: GROUP, participants: ['998877@lid'], action: 'add', author: ACTOR } },
		{ name: 'group-participants.update', payload: { id: GROUP, participants: ['6284444444444@s.whatsapp.net'], action: 'add', author: ACTOR } },
		{ name: 'group-participants.update', payload: { id: GROUP, participants: ['6285555555555@s.whatsapp.net'], action: 'remove', author: ACTOR } }
	])
})

test('HB-607: request and member_tag branches resolve non-jid participants', async () => {
	const { port, events } = makeNotifications()
	port.emitNode('notification', gp2('FP-req-lid', [node('request', {}, [node('participant', { lid: '776655@lid' })])]))
	port.emitNode(
		'notification',
		gp2('FP-req-phone', [node('membership_approval_request', {}, [node('participant', { phone_number: '6286666666666' })])])
	)
	port.emitNode('notification', gp2('FP-tag-phone', [node('member_tag', {}, [node('participant', { phone_number: '6287777777777' })])]))
	await flush()
	assert.deepEqual(events, [
		{ name: 'group.join-request', payload: { id: GROUP, participant: '776655@lid', action: 'request', author: ACTOR } },
		{ name: 'group.join-request', payload: { id: GROUP, participant: '6286666666666@s.whatsapp.net', action: 'membership_approval_request', author: ACTOR } },
		{ name: 'group.member-tag.update', payload: { id: GROUP, participant: '6287777777777@s.whatsapp.net' } }
	])
})

test('HB-607: parseGroupNode normalises a phone_number-only participant to a phone JID', () => {
	const meta = parseGroupNode(
		node('group', { id: '12345', subject: 'G' }, [
			node('participant', { phone_number: '6283333333333' }),
			node('participant', { lid: '445566@lid' }),
			node('participant', { jid: '6281111111111@s.whatsapp.net', phone_number: '6281111111111' })
		])
	)
	assert.deepEqual(
		meta.participants.map((entry) => entry.id),
		['6283333333333@s.whatsapp.net', '445566@lid', '6281111111111@s.whatsapp.net'],
		'a bare digit string is not a routable JID; the jid attribute still wins when present'
	)
	assert.equal(meta.participants[0].phoneNumber, '6283333333333@s.whatsapp.net', 'the bare phone_number is recorded as the canonical PN address')
})

// ---- newsletter ---------------------------------------------------------------

test('HB-585: a partial thread_metadata falls back to the flat fields per field', () => {
	const mixed = parseNewsletterMetadata({
		id: '123@newsletter',
		name: 'FlatName',
		description: 'flat desc',
		invite: 'inv1',
		subscribers: 42,
		thread_metadata: {}
	})
	assert.equal(mixed.name, 'FlatName')
	assert.equal(mixed.description, 'flat desc')
	assert.equal(mixed.invite, 'inv1')
	assert.equal(mixed.subscribers, 42)

	const mixed2 = parseNewsletterMetadata({
		id: '123@newsletter',
		name: 'FlatName',
		subscribers: 42,
		thread_metadata: { name: { text: 'ThreadName' } }
	})
	assert.equal(mixed2.name, 'ThreadName', 'a thread field that is present still wins')
	assert.equal(mixed2.subscribers, 42, 'a thread field that is absent falls back to the flat field')
})

test('HB-585 control: pure flat and pure thread shapes still parse', () => {
	const flat = parseNewsletterMetadata({ id: '123@newsletter', name: 'FlatName', subscribers: 42 })
	assert.equal(flat.name, 'FlatName')
	assert.equal(flat.subscribers, 42)
	const thread = parseNewsletterMetadata({
		id: '123@newsletter',
		thread_metadata: { name: { text: 'ThreadName' }, subscribers_count: '77' }
	})
	assert.equal(thread.name, 'ThreadName')
	assert.equal(thread.subscribers, 77)
})

// ---- presence -----------------------------------------------------------------

const makePresence = () => {
	const port = new FakePort()
	const bus = new TypedBus()
	const events = []
	bus.on('presence.update', (payload) => events.push(payload))
	const service = new PresenceService(port, bus)
	service.start()
	return { port, events }
}

test('HB-586: a presence stanza without a type attribute is available', () => {
	const { port, events } = makePresence()
	port.emitNode('presence', node('presence', { from: '628222@s.whatsapp.net' }))
	assert.equal(events.length, 1)
	assert.equal(events[0].id, '628222@s.whatsapp.net')
	assert.equal(events[0].presences['628222@s.whatsapp.net'].lastKnownPresence, 'available')
})

test('HB-586 control: handshake presence types are still not surfaced', () => {
	const { port, events } = makePresence()
	port.emitNode('presence', node('presence', { from: '628222@s.whatsapp.net', type: 'subscribe' }))
	assert.deepEqual(events, [])
})

test('HB-587: a group chatstate is attributed to its participant, not the group', () => {
	const { port, events } = makePresence()
	port.emitNode(
		'chatstate',
		node('chatstate', { from: GROUP, participant: '628999@s.whatsapp.net', to: '628111@s.whatsapp.net' }, [node('composing', {})])
	)
	assert.equal(events.length, 1)
	// HB-752 addendum 4: the chat slot names the group;
	// the presences key names the typer.
	assert.equal(events[0].id, GROUP)
	assert.equal(events[0].presences['628999@s.whatsapp.net'].lastKnownPresence, 'composing')
})

test('HB-587 control: a direct chatstate is still attributed to its sender', () => {
	const { port, events } = makePresence()
	port.emitNode('chatstate', node('chatstate', { from: '628222@s.whatsapp.net', to: '628111@s.whatsapp.net' }, [node('composing', {})]))
	assert.equal(events.length, 1)
	assert.equal(events[0].id, '628222@s.whatsapp.net')
})

// ---- chats --------------------------------------------------------------------

test('HB-588: chatModify applies every key of a multi-key modification', async () => {
	const specs = []
	const fakePatcher = {
		applyPatch: async (spec) => {
			specs.push(spec)
		}
	}
	const bus = new TypedBus()
	const events = []
	bus.on('chats.update', (payload) => events.push(payload))
	bus.on('chats.delete', (payload) => events.push(payload))
	const chats = new ChatsService(new FakePort(), bus, fakePatcher)
	await chats.chatModify('628222@s.whatsapp.net', { archive: true, pin: true })
	assert.equal(specs.length, 2, 'both the archive and the pin patch must be applied')
	assert.deepEqual(
		specs.map((spec) => spec.index[0]),
		['archive', 'pin_v1']
	)
	assert.deepEqual(events, [
		{ chats: [{ id: '628222@s.whatsapp.net', archived: true }] },
		{ chats: [{ id: '628222@s.whatsapp.net', pinned: true }] }
	])

	specs.length = 0
	events.length = 0
	await chats.chatModify('628222@s.whatsapp.net', { mute: 1794000000, markRead: true, star: { messageId: 'M1', starred: true } })
	assert.equal(specs.length, 3, 'mute, markRead and star must all be applied')
	assert.deepEqual(events, [
		{ chats: [{ id: '628222@s.whatsapp.net', muteEnd: 1794000000 }] },
		{ chats: [{ id: '628222@s.whatsapp.net', markRead: true }] },
		{ chats: [{ id: '628222@s.whatsapp.net', star: { fromMe: false, messageId: 'M1', starred: true } }] }
	])
})

test('HB-588 control: chatModify with no recognised key still rejects', async () => {
	const fakePatcher = {
		applyPatch: async () => {
			throw new Error('must not be called')
		}
	}
	const chats = new ChatsService(new FakePort(), undefined, fakePatcher)
	await assert.rejects(
		() => chats.chatModify('628222@s.whatsapp.net', {}),
		(err) => err.code === 'service/invalid-request'
	)
	// HB-729 addendum 11: delete:false is a recognised
	// modification that applies nothing (no patch call).
	await chats.chatModify('628222@s.whatsapp.net', { delete: false })
	await assert.rejects(
		() => chats.chatModify('628222@s.whatsapp.net', { bogus: true }),
		(err) => err.code === 'service/invalid-request',
		'an unrecognised key still has no recognised modification'
	)
})

// ---- groups outbound ------------------------------------------------------------

const makeGroups = () => {
	const port = new FakePort()
	port.responder = (queried) => {
		const actionNode = queried.content?.[0]
		if (actionNode && ['add', 'remove', 'promote', 'demote'].includes(actionNode.tag)) {
			return iqResult([
				node(actionNode.tag, {}, (actionNode.content ?? []).map((entry) => node('participant', { jid: entry.attrs.jid })))
			])
		}

		return iqResult([])
	}
	const bus = new TypedBus()
	const events = []
	for (const name of ['groups.update', 'group-participants.update']) {
		bus.on(name, (payload) => events.push({ name, payload }))
	}

	return { port, bus, events, groups: new GroupsService(port, bus) }
}

test('HB-589: toggleEphemeral, joinApprovalMode and memberAddMode emit groups.update', async () => {
	const { events, groups } = makeGroups()
	await groups.toggleEphemeral(GROUP, 86400)
	await groups.toggleEphemeral(GROUP, 0)
	await groups.joinApprovalMode(GROUP, true)
	await groups.memberAddMode(GROUP, 'all_member')
	assert.deepEqual(events, [
		{ name: 'groups.update', payload: { groups: [{ id: GROUP, ephemeralDuration: 86400 }] } },
		{ name: 'groups.update', payload: { groups: [{ id: GROUP, ephemeralDuration: 0 }] } },
		{ name: 'groups.update', payload: { groups: [{ id: GROUP, joinApprovalMode: true }] } },
		{ name: 'groups.update', payload: { groups: [{ id: GROUP, memberAddMode: 'all_member' }] } }
	])
})

test('HB-590: participantsUpdate with an empty list rejects and sends nothing', async () => {
	const { port, groups } = makeGroups()
	await assert.rejects(
		() => groups.participantsUpdate(GROUP, [], 'add'),
		(err) => err.code === 'service/invalid-request',
		'an empty participant list must fail loudly like favoritesPatch, not resolve as a silent success'
	)
	assert.equal(port.queries.length, 0)
})

// ---- contacts -------------------------------------------------------------------

test('HB-591: onWhatsApp reports a number the server never answered as unverified', async () => {
	const port = new FakePort()
	port.responder = () =>
		iqResult([
			node('usync', {}, [
				node('list', {}, [node('user', { jid: '628111@s.whatsapp.net' }, [node('contact', { type: 'in' }, '+628111')])])
			])
		])
	const contacts = new ContactsService(port)
	const results = await contacts.onWhatsApp(['628111', '628999'])
	assert.deepEqual(results, [
		{ jid: '628111@s.whatsapp.net', exists: true },
		{ jid: '628999@s.whatsapp.net', exists: false, verified: false }
	])
})

test('HB-591 control: a number the server marks out keeps its plain unverified-free shape', async () => {
	const port = new FakePort()
	port.responder = () =>
		iqResult([
			node('usync', {}, [
				node('list', {}, [
					node('user', { jid: '628111@s.whatsapp.net' }, [node('contact', { type: 'in' }, '+628111')]),
					node('user', { jid: '628999@s.whatsapp.net' }, [node('contact', { type: 'out' }, '+628999')])
				])
			])
		])
	const contacts = new ContactsService(port)
	const results = await contacts.onWhatsApp(['628111', '628999'])
	assert.deepEqual(results, [
		{ jid: '628111@s.whatsapp.net', exists: true },
		{ jid: '628999@s.whatsapp.net', exists: false }
	])
})
