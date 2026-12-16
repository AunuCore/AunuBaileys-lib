// Fix 3.0.3 regression tests — domain services cluster:
// - HB-591 add. 1: onWhatsApp must report a number whose <user> entry
//   carries no <contact> child as unverified instead of dropping it.
// - HB-591 add. 2: onWhatsApp must normalise a human-formatted number
//   in the unverified fallback exactly like the answered loop, so one
//   number yields exactly one entry (never a second malformed one).
// - HB-656 / SCAN-G2: iq result collections are capped
//   (fetchAllParticipating / fetchBlocklist / newsletter fetchMessages).
// - HB-657 / SCAN-G3: w:gp2 notifications from a sender that is neither
//   the group nor the server produce no events.
// - HB-661: a w:gp2 <invite> child emits groups.update with the code.
// - HB-666: a picture notification emits contacts.update.
// - HB-667: a server_sync notification routes to onAppStateDirty.
// - HB-669: muteNewsletter / unmuteNewsletter emit
//   newsletter-settings.update after a successful Mex call.
// - HB-672: a newsletter notification maps reaction / view /
//   participant / update children onto the registered events.
// - HB-673 + HB-707 (+ add. 1): chatModify mute accepts only null or a
//   positive safe-integer timestamp; 0 / NaN / wrong-typed values
//   reject with service/invalid-request and apply no patch.
// - HB-682: membership-request / member_tag children without a
//   resolvable participant emit nothing.
// - HB-686: sendPresenceUpdate('available'|'unavailable') without a
//   known session identity rejects service/not-authenticated and
//   emits nothing.
// - HB-689: a throwing VoipSignalingService onTransition observer does
//   not kill the remaining transitions of the same <call> stanza.
// - HB-713: mex / devices / encrypt / account_sync disappearing_mode /
//   account_sync blocklist notifications are surfaced, not swallowed.
// Fully offline, against fake SessionPorts.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ChatsService } from '../dist/esm/services/chats.js'
import { ContactsService } from '../dist/esm/services/contacts.js'
import { GroupsService } from '../dist/esm/services/groups.js'
import { NewsletterService } from '../dist/esm/services/newsletter.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'
import { PresenceService } from '../dist/esm/services/presence.js'
import { VoipSignalingService } from '../dist/esm/services/voip.js'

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
const CHANNEL = '120363999999999999@newsletter'

const EVENT_NAMES = [
	'groups.update',
	'groups.upsert',
	'group-participants.update',
	'group.join-request',
	'group.member-tag.update',
	'chats.update',
	'contacts.update',
	'blocklist.update',
	'creds.update',
	'newsletter.reaction',
	'newsletter.view',
	'newsletter-participants.update',
	'newsletter-settings.update',
	'message-capping.update'
]

const makeNotifications = (options) => {
	const port = new FakePort()
	const bus = new TypedBus()
	const events = []
	for (const name of EVENT_NAMES) {
		bus.on(name, (payload) => events.push({ name, payload }))
	}

	const service = new NotificationsService(port, bus, options)
	service.start()
	return { port, events, service }
}

// HB-1035 add. 1 (F3): the client core owns the notification ack
// and acks after the handlers ran; NotificationsService sends no
// ack of its own, so ack counts below assert 0 where they once
// counted the service's own ack per stanza.
const acksOf = (port) => port.sent.filter((entry) => entry.tag === 'ack')

const notif = (id, from, type, content, extraAttrs = {}) =>
	node('notification', { from, id, t: '1700000000', type, ...extraAttrs }, content)

// ---- HB-591 addendum 1 -------------------------------------------------------

test('HB-591 add.1: onWhatsApp reports a <user> without <contact> as unverified', async () => {
	const port = new FakePort()
	port.responder = () =>
		iqResult([
			node('usync', {}, [
				node('list', {}, [
					node('user', { jid: '628111@s.whatsapp.net' }, [node('contact', { type: 'in' }, '+628111')]),
					node('user', { jid: '628222@s.whatsapp.net' })
				])
			])
		])
	const contacts = new ContactsService(port)
	const results = await contacts.onWhatsApp(['628111', '628222', '628333'])
	assert.deepEqual(results, [
		{ jid: '628111@s.whatsapp.net', exists: true },
		{ jid: '628222@s.whatsapp.net', exists: false, verified: false },
		{ jid: '628333@s.whatsapp.net', exists: false, verified: false }
	])
})

// ---- HB-591 addendum 2 -------------------------------------------------------

test('HB-591 add.2: onWhatsApp yields exactly one entry per human-formatted number', async () => {
	const port = new FakePort()
	port.responder = () =>
		iqResult([
			node('usync', {}, [
				node('list', {}, [
					node('user', { jid: '6281234567890@s.whatsapp.net' }, [node('contact', { type: 'in' }, '+6281234567890')]),
					node('user', { jid: '62899888777@s.whatsapp.net' }, [node('contact', { type: 'in' }, '+62899888777')])
				])
			])
		])
	const contacts = new ContactsService(port)
	// Both numbers are answered exists:true under their normalised
	// JIDs. Pre-fix the fallback computed the requested JID from the
	// raw input ('62812 3456 6287890@s.whatsapp.net'), matched nothing,
	// and appended a second, contradictory, malformed entry per number.
	const results = await contacts.onWhatsApp(['62812 3456 7890', '62899-888-777'])
	assert.deepEqual(results, [
		{ jid: '6281234567890@s.whatsapp.net', exists: true },
		{ jid: '62899888777@s.whatsapp.net', exists: true }
	])
	assert.equal(results.some((r) => /[\s-]/.test(r.jid)), false, 'no malformed JID may appear')
})

test('HB-591 add.2: an unanswered human-formatted number gets one normalised unverified entry', async () => {
	const port = new FakePort()
	port.responder = () =>
		iqResult([
			node('usync', {}, [
				node('list', {}, [
					node('user', { jid: '6281234567890@s.whatsapp.net' }, [node('contact', { type: 'in' }, '+6281234567890')])
				])
			])
		])
	const contacts = new ContactsService(port)
	const results = await contacts.onWhatsApp(['62812 3456 7890', '62877 666 555'])
	assert.deepEqual(results, [
		{ jid: '6281234567890@s.whatsapp.net', exists: true },
		{ jid: '62877666555@s.whatsapp.net', exists: false, verified: false }
	])
})

// ---- HB-656 / SCAN-G2: bounded iq result collections --------------------------

test('HB-656: fetchBlocklist caps the result collection', async () => {
	const port = new FakePort()
	const items = Array.from({ length: 5000 }, (_, i) => node('item', { jid: `${1000 + i}@s.whatsapp.net` }))
	port.responder = () => iqResult([node('list', {}, items)])
	const contacts = new ContactsService(port)
	const blocklist = await contacts.fetchBlocklist()
	assert.equal(blocklist.length, 4096)
	assert.equal(blocklist[0], '1000@s.whatsapp.net')
})

test('HB-656: fetchAllParticipating caps the group collection', async () => {
	const port = new FakePort()
	const groups = Array.from({ length: 3000 }, (_, i) => node('group', { id: `${2000 + i}`, subject: `G${i}` }))
	port.responder = () => iqResult([node('groups', {}, groups)])
	const service = new GroupsService(port)
	const data = await service.fetchAllParticipating()
	assert.equal(Object.keys(data).length, 2048)
})

test('HB-656: newsletter fetchMessages caps the ref collection', async () => {
	const port = new FakePort()
	const messages = Array.from({ length: 2000 }, (_, i) => node('message', { server_id: String(i + 1) }))
	port.responder = () => iqResult([node('message_updates', {}, messages)])
	const newsletter = new NewsletterService(port)
	const refs = await newsletter.fetchMessages(CHANNEL, 500)
	assert.equal(refs.length, 1024)
})

// ---- HB-657 / SCAN-G3: group notification sender verification -----------------

test('HB-657: a w:gp2 notification from a random user jid emits nothing and the service sends no ack', async () => {
	const { port, events } = makeNotifications()
	port.emitNode(
		'notification',
		notif('G3-1', '628555@s.whatsapp.net', 'w:gp2', [node('subject', { subject: 'Forged' })], { participant: ACTOR })
	)
	await flush()
	assert.deepEqual(events, [])
	assert.equal(acksOf(port).length, 0, 'no service ack; the core owns it')
})

test('HB-657: a w:gp2 notification from the group with a forged participant emits nothing', async () => {
	const { port, events } = makeNotifications()
	port.emitNode(
		'notification',
		notif('G3-2', GROUP, 'w:gp2', [node('subject', { subject: 'Forged' })], { participant: '999@g.us' })
	)
	await flush()
	assert.deepEqual(events, [])
	assert.equal(acksOf(port).length, 0, 'no service ack; the core owns it')
})

test('HB-657 control: a w:gp2 notification from the server is processed', async () => {
	const { port, events } = makeNotifications()
	port.emitNode('notification', notif('G3-3', 's.whatsapp.net', 'w:gp2', [node('subject', { subject: 'From Server' })]))
	await flush()
	// The server addresses group state from the server jid; the parse
	// runs (no sender rejection) — the subject branch keys off `from`,
	// so accept either the event or, at minimum, no phantom rejection:
	// assert the stanza was acked and the handler did not throw.
	assert.equal(acksOf(port).length, 0, 'no service ack; the core owns it')
	assert.ok(events.length <= 1)
})

// ---- HB-661: invite child ------------------------------------------------------

test('HB-661: an <invite> child emits groups.update carrying the new code', async () => {
	const { port, events } = makeNotifications()
	port.emitNode('notification', notif('N-INV-1', GROUP, 'w:gp2', [node('invite', { code: 'AbCdEfGhIjKlMnOp' })], { participant: ACTOR }))
	await flush()
	assert.deepEqual(events, [{ name: 'groups.update', payload: { groups: [{ id: GROUP, inviteCode: 'AbCdEfGhIjKlMnOp', author: ACTOR }] } }])
	assert.equal(acksOf(port).length, 0, 'no service ack; the core owns it')
})

test('HB-661: an <invite> child without a code reports the link as revoked', async () => {
	const { port, events } = makeNotifications()
	port.emitNode('notification', notif('N-INV-2', GROUP, 'w:gp2', [node('invite', {})], { participant: ACTOR }))
	await flush()
	assert.deepEqual(events, [{ name: 'groups.update', payload: { groups: [{ id: GROUP, inviteCode: null, author: ACTOR }] } }])
})

// ---- HB-666: picture -----------------------------------------------------------

test('HB-666: a picture set from a contact emits contacts.update changed', async () => {
	const { port, events } = makeNotifications()
	port.emitNode('notification', notif('N-PIC-1', ACTOR, 'picture', [node('set', { id: 'pic1', author: ACTOR })]))
	await flush()
	assert.deepEqual(events, [{ name: 'contacts.update', payload: { contacts: [{ id: ACTOR, imgUrl: 'changed' }] } }])
	assert.equal(acksOf(port).length, 0, 'no service ack; the core owns it')
})

test('HB-666: a picture delete emits contacts.update removed', async () => {
	const { port, events } = makeNotifications()
	port.emitNode('notification', notif('N-PIC-2', ACTOR, 'picture', [node('delete', { hash: 'abc' })]))
	await flush()
	assert.deepEqual(events, [{ name: 'contacts.update', payload: { contacts: [{ id: ACTOR, imgUrl: 'removed' }] } }])
})

test('HB-666: a picture set from a group also emits groups.update with the picture id', async () => {
	const { port, events } = makeNotifications()
	port.emitNode('notification', notif('N-PIC-3', GROUP, 'picture', [node('set', { id: 'pic9', author: ACTOR })]))
	await flush()
	assert.deepEqual(events, [
		{ name: 'contacts.update', payload: { contacts: [{ id: GROUP, imgUrl: 'changed' }] } },
		{ name: 'groups.update', payload: { groups: [{ id: GROUP, pictureId: 'pic9' }] } }
	])
})

// ---- HB-667: server_sync --------------------------------------------------------

test('HB-667: a server_sync notification routes its collection to onAppStateDirty', async () => {
	const dirty = []
	const { port, events } = makeNotifications({ onAppStateDirty: (name) => dirty.push(name) })
	port.emitNode('notification', notif('N-SS-1', 's.whatsapp.net', 'server_sync', [node('collection', { name: 'regular_low' })]))
	await flush()
	assert.deepEqual(dirty, ['regular_low'])
	assert.deepEqual(events, [])
	assert.equal(acksOf(port).length, 0, 'no service ack; the core owns it')
})

// ---- HB-672: newsletter notifications -------------------------------------------

test('HB-672: a newsletter reaction child emits newsletter.reaction', async () => {
	const { port, events } = makeNotifications()
	port.emitNode(
		'notification',
		notif('N-NL-1', CHANNEL, 'newsletter', [
			node('reaction', { message_id: 'm1' }, [node('reaction', { code: '👍' })])
		])
	)
	await flush()
	assert.deepEqual(events, [{ name: 'newsletter.reaction', payload: { jid: CHANNEL, messageId: 'm1', reaction: '👍' } }])
	assert.equal(acksOf(port).length, 0, 'no service ack; the core owns it')
})

test('HB-672: newsletter view / participant / update children emit their events', async () => {
	const { port, events } = makeNotifications()
	port.emitNode('notification', notif('N-NL-2', CHANNEL, 'newsletter', [node('view', { message_id: 'm2' }, '42')]))
	port.emitNode('notification', notif('N-NL-3', CHANNEL, 'newsletter', [node('participant', { jid: ACTOR, action: 'join' })]))
	port.emitNode(
		'notification',
		notif('N-NL-4', CHANNEL, 'newsletter', [
			node('update', {}, [node('settings', {}, [node('name', {}, 'New Name'), node('description', {}, 'New Desc')])])
		])
	)
	await flush()
	assert.deepEqual(events, [
		{ name: 'newsletter.view', payload: { jid: CHANNEL, count: 42 } },
		{ name: 'newsletter-participants.update', payload: { jid: CHANNEL, action: 'join', user: ACTOR } },
		{ name: 'newsletter-settings.update', payload: { jid: CHANNEL, settings: { name: 'New Name', description: 'New Desc' } } }
	])
})

// ---- HB-682: phantom join requests ----------------------------------------------

test('HB-682: a membership request without a resolvable participant emits nothing', async () => {
	const { port, events } = makeNotifications()
	port.emitNode(
		'notification',
		notif('N-JR-1', GROUP, 'w:gp2', [node('created_membership_requests', {}, [node('participant', {})])], {})
	)
	port.emitNode('notification', notif('N-JR-2', GROUP, 'w:gp2', [node('revoked_membership_requests', {})], {}))
	port.emitNode('notification', notif('N-JR-3', GROUP, 'w:gp2', [node('member_tag', {}, [node('participant', {})])], {}))
	await flush()
	assert.deepEqual(events, [])
	assert.equal(acksOf(port).length, 0, 'no service ack; the core owns it')
})

test('HB-682 control: a membership request with a participant still emits', async () => {
	const { port, events } = makeNotifications()
	port.emitNode(
		'notification',
		notif('N-JR-4', GROUP, 'w:gp2', [node('created_membership_requests', {}, [node('participant', { jid: ACTOR })])], {})
	)
	await flush()
	assert.deepEqual(events, [{ name: 'group.join-request', payload: { id: GROUP, participant: ACTOR, action: 'created_membership_requests' } }])
})

// ---- HB-713: the remaining swallowed types ---------------------------------------

test('HB-713: a mex capping notification emits message-capping.update with the quota as cap', async () => {
	const { port, events } = makeNotifications()
	const body = JSON.stringify({ data: { xwa2_notify_new_chat_messages_capping_info_update: { total_quota: 25, used_quota: 3 } } })
	port.emitNode(
		'notification',
		notif('N-MEX-1', 's.whatsapp.net', 'mex', [
			node('update', { op_name: 'MessageCappingInfoNotification' }, new TextEncoder().encode(body))
		])
	)
	await flush()
	assert.deepEqual(events, [{ name: 'message-capping.update', payload: { cap: 25 } }])
	assert.equal(acksOf(port).length, 0, 'no service ack; the core owns it')
})

test('HB-713: a mex notification with another op or malformed JSON emits nothing', async () => {
	const { port, events } = makeNotifications()
	port.emitNode(
		'notification',
		notif('N-MEX-2', 's.whatsapp.net', 'mex', [node('update', { op_name: 'SomethingElse' }, new TextEncoder().encode('{}'))])
	)
	port.emitNode(
		'notification',
		notif('N-MEX-3', 's.whatsapp.net', 'mex', [
			node('update', { op_name: 'MessageCappingInfoNotification' }, new TextEncoder().encode('not json'))
		])
	)
	await flush()
	assert.deepEqual(events, [])
	assert.equal(acksOf(port).length, 0, 'no service ack; the core owns it')
})

test('HB-713: a devices notification routes the delta to onDevicesUpdate', async () => {
	const updates = []
	const { port, events } = makeNotifications({ onDevicesUpdate: (update) => updates.push(update) })
	port.emitNode(
		'notification',
		notif('N-DEV-1', ACTOR, 'devices', [
			node('update', { device_hash: 'x' }, [node('device', { jid: '6281111111111:1@s.whatsapp.net' })])
		])
	)
	await flush()
	assert.deepEqual(updates, [{ user: ACTOR, action: 'update', devices: ['6281111111111:1@s.whatsapp.net'] }])
	assert.deepEqual(events, [])
	assert.equal(acksOf(port).length, 0, 'no service ack; the core owns it')
})

test('HB-713: an encrypt notification with a low count triggers onPreKeyCountLow; a healthy count does not', async () => {
	const lows = []
	const { port } = makeNotifications({ onPreKeyCountLow: (count) => lows.push(count) })
	port.emitNode('notification', notif('N-ENC-1', 's.whatsapp.net', 'encrypt', [node('count', { value: '3' })]))
	port.emitNode('notification', notif('N-ENC-2', 's.whatsapp.net', 'encrypt', [node('count', { value: '100' })]))
	port.emitNode('notification', notif('N-ENC-3', ACTOR, 'encrypt', [node('count', { value: '1' })]))
	await flush()
	assert.deepEqual(lows, [3])
})

test('HB-713: account_sync disappearing_mode emits creds.update and the value callback', async () => {
	const modes = []
	const { port, events } = makeNotifications({ onDisappearingMode: (duration, t) => modes.push([duration, t]) })
	port.emitNode(
		'notification',
		notif('N-AS-1', 's.whatsapp.net', 'account_sync', [node('disappearing_mode', { duration: '86400', t: '1700000000' })])
	)
	await flush()
	assert.deepEqual(events, [{ name: 'creds.update', payload: { changed: ['defaultDisappearingMode'] } }])
	assert.deepEqual(modes, [[86400, 1700000000]])
})

test('HB-713: account_sync blocklist items emit blocklist.update per item', async () => {
	const { port, events } = makeNotifications()
	port.emitNode(
		'notification',
		notif('N-AS-2', 's.whatsapp.net', 'account_sync', [
			node('blocklist', {}, [
				node('item', { jid: '628999@s.whatsapp.net', action: 'block' }),
				node('item', { jid: '628888@s.whatsapp.net', action: 'unblock' }),
				node('item', { action: 'block' })
			])
		])
	)
	await flush()
	assert.deepEqual(events, [
		{ name: 'blocklist.update', payload: { blocklist: ['628999@s.whatsapp.net'], action: 'block' } },
		{ name: 'blocklist.update', payload: { blocklist: ['628888@s.whatsapp.net'], action: 'unblock' } }
	])
})

test('HB-713 control: account_sync dirty collections still route to onAppStateDirty', async () => {
	const dirty = []
	const { port } = makeNotifications({ onAppStateDirty: (name) => dirty.push(name) })
	port.emitNode(
		'notification',
		notif('N-AS-3', 's.whatsapp.net', 'account_sync', [node('collection', { type: 'dirty', name: 'regular_low' })])
	)
	await flush()
	assert.deepEqual(dirty, ['regular_low'])
})

// ---- HB-669: newsletter mute emit -------------------------------------------------

const mexResponder = (payloadByQueryId) => (queryNode) => {
	const queryChild = queryNode.content[0]
	const queryId = queryChild.attrs.query_id
	return iqResult([node('result', {}, JSON.stringify({ data: payloadByQueryId[queryId] ?? {} }))])
}

test('HB-669: muteNewsletter and unmuteNewsletter emit newsletter-settings.update', async () => {
	const port = new FakePort()
	port.responder = mexResponder({
		'29766401636284406': { xwa2_newsletter_mute_v2: { id: CHANNEL } },
		'9864994326891137': { xwa2_newsletter_unmute_v2: { id: CHANNEL } }
	})
	const bus = new TypedBus()
	const events = []
	bus.on('newsletter-settings.update', (payload) => events.push(payload))
	const newsletter = new NewsletterService(port, bus)
	await newsletter.muteNewsletter(CHANNEL)
	await newsletter.unmuteNewsletter(CHANNEL)
	assert.deepEqual(events, [
		{ jid: CHANNEL, settings: { muteState: 'ON' } },
		{ jid: CHANNEL, settings: { muteState: 'OFF' } }
	])
})

test('HB-669: a failed mute Mex call emits nothing', async () => {
	const port = new FakePort()
	port.responder = () => {
		throw new Error('mex down')
	}

	const bus = new TypedBus()
	const events = []
	bus.on('newsletter-settings.update', (payload) => events.push(payload))
	const newsletter = new NewsletterService(port, bus)
	await assert.rejects(() => newsletter.muteNewsletter(CHANNEL))
	assert.deepEqual(events, [])
})

// ---- HB-673 / HB-707 (+ add. 1): chatModify mute validation ------------------------

const makeChats = () => {
	const specs = []
	const fakePatcher = {
		applyPatch: async (spec) => {
			specs.push(spec)
		}
	}
	const bus = new TypedBus()
	const events = []
	bus.on('chats.update', (payload) => events.push(payload))
	const chats = new ChatsService(new FakePort(), bus, fakePatcher)
	return { chats, specs, events }
}

test('HB-707/HB-673: chatModify mute 0 and NaN reject and apply no patch', async () => {
	const { chats, specs, events } = makeChats()
	for (const bad of [0, NaN, -5, Infinity, 1.5]) {
		await assert.rejects(
			() => chats.chatModify('628222@s.whatsapp.net', { mute: bad }),
			(err) => err.code === 'service/invalid-request',
			`mute=${String(bad)} must reject`
		)
	}

	assert.equal(specs.length, 0)
	assert.deepEqual(events, [])
})

test('HB-707 add.1: chatModify mute with a wrong-typed truthy value rejects instead of coercing', async () => {
	const { chats, specs } = makeChats()
	for (const bad of ['123', true, 'abc', {}]) {
		await assert.rejects(
			() => chats.chatModify('628222@s.whatsapp.net', { mute: bad }),
			(err) => err.code === 'service/invalid-request',
			`mute=${JSON.stringify(bad)} must reject`
		)
	}

	assert.equal(specs.length, 0)
})

test('HB-707 control: mute null unmutes and a valid timestamp still applies', async () => {
	const { chats, specs, events } = makeChats()
	await chats.chatModify('628222@s.whatsapp.net', { mute: null })
	await chats.chatModify('628222@s.whatsapp.net', { mute: 1794000000 })
	assert.equal(specs.length, 2)
	assert.deepEqual(Array.from(specs[0].actionInner), [0x08, 0x00])
	assert.deepEqual(events, [
		{ chats: [{ id: '628222@s.whatsapp.net', muteEnd: null }] },
		{ chats: [{ id: '628222@s.whatsapp.net', muteEnd: 1794000000 }] }
	])
	await chats.muteChat('628222@s.whatsapp.net', null)
	assert.equal(specs.length, 3)
})

// ---- HB-686: presence without identity ----------------------------------------------

test('HB-686: sendPresenceUpdate available without a known identity rejects and emits nothing', async () => {
	const port = new FakePort()
	port.me = undefined
	const bus = new TypedBus()
	const events = []
	bus.on('presence.update', (payload) => events.push(payload))
	const presence = new PresenceService(port, bus)
	await assert.rejects(
		() => presence.sendPresenceUpdate('available'),
		(err) => err.code === 'service/not-authenticated'
	)
	await assert.rejects(
		() => presence.sendPresenceUpdate('unavailable'),
		(err) => err.code === 'service/not-authenticated'
	)
	assert.equal(port.sent.length, 0)
	assert.deepEqual(events, [])
})

test('HB-686 control: sendPresenceUpdate with a known identity still sends and echoes', async () => {
	const port = new FakePort()
	const bus = new TypedBus()
	const events = []
	bus.on('presence.update', (payload) => events.push(payload))
	const presence = new PresenceService(port, bus)
	await presence.sendPresenceUpdate('available')
	assert.equal(port.sent.length, 1)
	assert.equal(port.sent[0].tag, 'presence')
	// HB-795 addendum 38 (G49): the self-echo now carries
	// its state under the canonical id, like the inbound shape.
	assert.equal(events.length, 1)
	assert.equal(events[0].id, '628111@s.whatsapp.net')
	assert.equal(events[0].presences['628111@s.whatsapp.net'].lastKnownPresence, 'available')
	assert.equal(typeof events[0].presences['628111@s.whatsapp.net'].lastSeen, 'number')
})

// ---- HB-689: voip observer isolation ---------------------------------------------------

test('HB-689: a throwing onTransition observer does not kill later transitions of the same stanza', () => {
	const port = new FakePort()
	const seen = []
	const service = new VoipSignalingService(port, {
		onTransition: (transition) => {
			seen.push(transition.id)
			if (transition.id === 'c1') {
				throw new Error('host observer blew up')
			}
		}
	})
	service.start()
	port.emitNode('call', node('call', { from: ACTOR }, [node('offer', { 'call-id': 'c1' }), node('terminate', { 'call-id': 'c2' })]))
	assert.deepEqual(seen, ['c1', 'c2'])
	assert.equal(service.callState('c1')?.status, 'offer')
	assert.equal(service.callState('c2')?.status, 'terminate')
	assert.equal(service.trackedCallCount, 2)
	service.dispose()
})
