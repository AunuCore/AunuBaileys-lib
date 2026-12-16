// Fix 3.0.5 regression tests — domain services cluster
// (groups / chats / presence / notifications):
// - HB-729 (already fixed in 3.0.3, pinned here): group setting
//   methods refuse wrong-typed values instead of coercing them.
// - HB-729 add. 1: chatModify refuses wrong-typed truthy values for
//   archive / pin / markRead / star.starred / star.fromMe / delete /
//   clear instead of coercing them into the opposite action.
// - HB-729 add. 2: a star payload without `starred` rejects instead
//   of silently sending an unstar patch.
// - HB-729 add. 3: a wrong-typed star `fromMe` rejects instead of
//   claiming the message was sent by the account owner.
// - HB-729 add. 4: settingUpdate with an empty / all-undefined
//   setting rejects instead of resolving as a silent no-op success.
// - HB-758: a malformed star payload (non-object, missing / numeric /
//   empty messageId) rejects and sends no patch.
// - HB-761: sendPresenceUpdate refuses unrecorded chatstate types
//   ('typing', 'online', numbers) instead of forwarding them as tags.
// - HB-768: ClientConfigOptions no longer declares the consumer-less
//   autoJoinChannels / autoJoinLimit / cachedGroupMetadata options.
// - HB-775: NotificationsService refuses options: null at
//   construction with a structured error.
// - HB-776: GroupsService refuses a null port at construction with a
//   structured error.
// - HB-672 add. 1: newsletter-participants.update carries the
//   participant identity (user / new_role / author), not just action.
// - HB-707 add. 2: chatModify({ mute: undefined }) rejects instead of
//   silently unmuting.
// - HB-754 (archive/pin/markRead facet): an explicit undefined key
//   counts as absent — alone it rejects as no modification, mixed
//   with a real key only the real key applies.
// - HB-752: a group chatstate without a participant emits no
//   presence.update (the typing state is not attributed to the group).
// Fully offline, against fake SessionPorts.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ChatsService } from '../dist/esm/services/chats.js'
import { GroupsService } from '../dist/esm/services/groups.js'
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
const PEER = '628222@s.whatsapp.net'
const ACTOR = '6281111111111@s.whatsapp.net'
const CHANNEL = '120363999999999999@newsletter'

const isInvalidRequest = (err) => err.code === 'service/invalid-request'

const makeGroups = () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const bus = new TypedBus()
	const events = []
	bus.on('groups.update', (payload) => events.push({ name: 'groups.update', payload }))
	return { port, bus, events, groups: new GroupsService(port, bus) }
}

const makeChats = () => {
	const specs = []
	const fakePatcher = {
		applyPatch: async (spec) => {
			specs.push(spec)
		}
	}
	const bus = new TypedBus()
	const events = []
	bus.on('chats.update', (payload) => events.push({ name: 'chats.update', payload }))
	bus.on('chats.delete', (payload) => events.push({ name: 'chats.delete', payload }))
	const chats = new ChatsService(new FakePort(), bus, fakePatcher)
	return { chats, specs, events }
}

// ---- HB-729 (already fixed — behaviour pinned) --------------------------------

test('HB-729: joinApprovalMode and memberAddMode refuse wrong-typed values without sending', async () => {
	const { port, events, groups } = makeGroups()
	await assert.rejects(() => groups.joinApprovalMode(GROUP, 'false'), isInvalidRequest)
	await assert.rejects(() => groups.joinApprovalMode(GROUP, 0), isInvalidRequest)
	await assert.rejects(() => groups.memberAddMode(GROUP, 'bogus'), isInvalidRequest)
	await assert.rejects(() => groups.settingUpdate(GROUP, { announce: 'false', restrict: 0 }), isInvalidRequest)
	assert.equal(port.queries.length, 0)
	assert.deepEqual(events, [])
})

test('HB-729 control: valid group setting values still send the recorded wire shapes', async () => {
	const { port, groups } = makeGroups()
	await groups.joinApprovalMode(GROUP, false)
	await groups.memberAddMode(GROUP, 'all_member')
	await groups.settingUpdate(GROUP, { announce: true })
	assert.equal(port.queries.length, 3)
	const approval = port.queries[0].content[0].content[0]
	assert.deepEqual(approval, { tag: 'group_join', attrs: { state: 'off' } })
	assert.equal(port.queries[1].content[0].content, 'all_member_add')
	assert.equal(port.queries[2].content[0].tag, 'announcement')
})

// ---- HB-729 addendum 1 ----------------------------------------------------------

test("HB-729 add.1: chatModify refuses the string 'false' for archive, pin and markRead", async () => {
	for (const mod of [{ archive: 'false' }, { pin: 'false' }, { markRead: 'false' }]) {
		const { chats, specs, events } = makeChats()
		await assert.rejects(() => chats.chatModify(PEER, mod), isInvalidRequest, `${JSON.stringify(mod)} must reject`)
		assert.equal(specs.length, 0)
		assert.deepEqual(events, [])
	}
})

test("HB-729 add.1: chatModify refuses the string 'false' for delete and clear instead of destroying the chat", async () => {
	for (const mod of [{ delete: 'false' }, { clear: 'false' }]) {
		const { chats, specs, events } = makeChats()
		await assert.rejects(() => chats.chatModify(PEER, mod), isInvalidRequest, `${JSON.stringify(mod)} must reject`)
		assert.equal(specs.length, 0)
		assert.deepEqual(events, [])
	}
})

test("HB-729 add.1: chatModify refuses a wrong-typed star starred / fromMe ('false' string, 1)", async () => {
	const { chats, specs } = makeChats()
	await assert.rejects(
		() => chats.chatModify(PEER, { star: { messageId: '3EB0ABC', starred: 'false' } }),
		isInvalidRequest
	)
	await assert.rejects(
		() => chats.chatModify(PEER, { star: { messageId: '3EB0ABC', starred: true, fromMe: 'false' } }),
		isInvalidRequest
	)
	assert.equal(specs.length, 0)
})

test('HB-729 add.1 control: real booleans still apply for archive, delete and clear', async () => {
	const { chats, specs, events } = makeChats()
	await chats.chatModify(PEER, { archive: false })
	await chats.chatModify(PEER, { delete: true })
	await chats.chatModify(PEER, { clear: true })
	assert.equal(specs.length, 3)
	assert.deepEqual(Array.from(specs[0].actionInner), [0x08, 0x00])
	assert.deepEqual(events, [
		{ name: 'chats.update', payload: { chats: [{ id: PEER, archived: false }] } },
		{ name: 'chats.delete', payload: { ids: [PEER] } },
		{ name: 'chats.update', payload: { chats: [{ id: PEER, cleared: true }] } }
	])
})

// ---- HB-729 addendum 2 ----------------------------------------------------------

test('HB-729 add.2: a star payload without starred rejects instead of sending an unstar patch', async () => {
	const { chats, specs, events } = makeChats()
	await assert.rejects(() => chats.chatModify(PEER, { star: { messageId: '3EB0ABC' } }), isInvalidRequest)
	assert.equal(specs.length, 0)
	assert.deepEqual(events, [])
})

test('HB-729 add.2 control: an explicit starred:false still sends the unstar patch', async () => {
	const { chats, specs } = makeChats()
	await chats.chatModify(PEER, { star: { messageId: '3EB0ABC', starred: false } })
	assert.equal(specs.length, 1)
	assert.deepEqual(specs[0].index, ['star', PEER, '3EB0ABC', '0', '0'])
	assert.deepEqual(Array.from(specs[0].actionInner), [0x08, 0x00])
})

// ---- HB-729 addendum 3 ----------------------------------------------------------

test('HB-729 add.3: a wrong-typed star fromMe rejects instead of claiming the message is fromMe', async () => {
	const { chats, specs } = makeChats()
	for (const fromMe of ['false', 1, 'yes']) {
		await assert.rejects(
			() => chats.chatModify(PEER, { star: { messageId: '3EB0ABC', starred: true, fromMe } }),
			isInvalidRequest,
			`fromMe=${JSON.stringify(fromMe)} must reject`
		)
	}

	assert.equal(specs.length, 0)
})

test('HB-729 add.3 control: fromMe true / false / absent map to the recorded index values', async () => {
	const { chats, specs } = makeChats()
	await chats.chatModify(PEER, { star: { messageId: '3EB0ABC', starred: true, fromMe: true } })
	await chats.chatModify(PEER, { star: { messageId: '3EB0ABC', starred: true, fromMe: false } })
	await chats.chatModify(PEER, { star: { messageId: '3EB0ABC', starred: true } })
	assert.deepEqual(
		specs.map((spec) => spec.index),
		[
			['star', PEER, '3EB0ABC', '1', '0'],
			['star', PEER, '3EB0ABC', '0', '0'],
			['star', PEER, '3EB0ABC', '0', '0']
		]
	)
})

// ---- HB-729 addendum 4 ----------------------------------------------------------

test('HB-729 add.4: settingUpdate with an empty or all-undefined setting rejects and sends nothing', async () => {
	for (const setting of [{}, { announce: undefined, restrict: undefined }, { announce: undefined }]) {
		const { port, events, groups } = makeGroups()
		await assert.rejects(() => groups.settingUpdate(GROUP, setting), isInvalidRequest)
		assert.equal(port.queries.length, 0)
		assert.deepEqual(events, [])
	}
})

test('HB-729 add.4 control: a setting with one defined key still applies', async () => {
	const { port, events, groups } = makeGroups()
	await groups.settingUpdate(GROUP, { announce: undefined, restrict: true })
	assert.equal(port.queries.length, 1)
	assert.equal(port.queries[0].content[0].tag, 'locked')
	assert.deepEqual(events, [{ name: 'groups.update', payload: { groups: [{ id: GROUP, restrict: true }] } }])
})

// ---- HB-758 ---------------------------------------------------------------------

test('HB-758: malformed star payloads reject and send no patch', async () => {
	const malformed = [
		true,
		{},
		{ starred: true },
		{ messageId: 123, starred: true },
		{ messageId: '', starred: true },
		{ messageId: null, starred: true }
	]
	for (const star of malformed) {
		const { chats, specs, events } = makeChats()
		await assert.rejects(() => chats.chatModify(PEER, { star }), isInvalidRequest, `star=${JSON.stringify(star)} must reject`)
		assert.equal(specs.length, 0)
		assert.deepEqual(events, [])
	}
})

test('HB-758 control: a well-formed star payload still applies', async () => {
	const { chats, specs } = makeChats()
	await chats.chatModify(PEER, { star: { messageId: '3EB0ABC', starred: true, fromMe: true } })
	assert.equal(specs.length, 1)
	assert.deepEqual(specs[0].index, ['star', PEER, '3EB0ABC', '1', '0'])
	assert.deepEqual(Array.from(specs[0].actionInner), [0x08, 0x01])
})

// ---- HB-761 ---------------------------------------------------------------------

const makePresence = () => {
	const port = new FakePort()
	const bus = new TypedBus()
	const events = []
	bus.on('presence.update', (payload) => events.push(payload))
	const presence = new PresenceService(port, bus)
	return { port, events, presence }
}

test('HB-761: sendPresenceUpdate refuses unrecorded chatstate types without sending', async () => {
	const { port, presence } = makePresence()
	for (const bad of ['typing', 'online', 123, 'availablex']) {
		await assert.rejects(() => presence.sendPresenceUpdate(bad, PEER), isInvalidRequest, `type=${String(bad)} must reject`)
	}

	assert.equal(port.sent.length, 0)
})

test('HB-761 control: composing / recording / paused still send their recorded chatstate shapes', async () => {
	const { port, presence } = makePresence()
	await presence.sendPresenceUpdate('composing', PEER)
	await presence.sendPresenceUpdate('recording', PEER)
	await presence.sendPresenceUpdate('paused', PEER)
	assert.deepEqual(
		port.sent.map((sentNode) => sentNode.content[0]),
		[
			{ tag: 'composing', attrs: {} },
			{ tag: 'composing', attrs: { media: 'audio' } },
			{ tag: 'paused', attrs: {} }
		]
	)
})

// ---- HB-768 ---------------------------------------------------------------------

test('HB-768: ClientConfigOptions no longer declares the consumer-less auto-join / group-cache options', () => {
	const source = readFileSync(new URL('../src/services/events-config.ts', import.meta.url), 'utf8')
	const declaration = source.slice(source.indexOf('export interface ClientConfigOptions'), source.indexOf('export const EXCLUDED_CONFIG_OPTIONS'))
	assert.equal(declaration.includes('autoJoinChannels'), false)
	assert.equal(declaration.includes('autoJoinLimit'), false)
	assert.equal(declaration.includes('cachedGroupMetadata'), false)
})

// ---- HB-775 ---------------------------------------------------------------------

test('HB-775: NotificationsService refuses options: null at construction with a structured error', () => {
	const port = new FakePort()
	assert.throws(
		() => new NotificationsService(port, new TypedBus(), null),
		(err) => err.code === 'service/invalid-request' && !(err instanceof TypeError)
	)
})

test('HB-775 control: valid options construct and the dirty callback still fires', async () => {
	const dirty = []
	const port = new FakePort()
	const service = new NotificationsService(port, new TypedBus(), { onAppStateDirty: (name) => dirty.push(name) })
	service.start()
	port.emitNode(
		'notification',
		node('notification', { from: '@s.whatsapp.net', id: 'N-775', type: 'account_sync' }, [
			node('collection', { type: 'dirty', name: 'regular_low' })
		])
	)
	await flush()
	assert.deepEqual(dirty, ['regular_low'])
	// HB-1035 add. 1 (F3): the client core owns the notification
	// ack; the service sends none, so this count is 0.
	assert.equal(port.sent.filter((entry) => entry.tag === 'ack').length, 0, 'no service ack; the core owns it')
	service.dispose()
})

// ---- HB-776 ---------------------------------------------------------------------

test('HB-776: GroupsService refuses a null port at construction with a structured error', () => {
	assert.throws(
		() => new GroupsService(null),
		(err) => err.code === 'service/invalid-request' && !(err instanceof TypeError)
	)
})

test('HB-776 control: a valid port constructs and getGroupMetadata resolves', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([node('group', { id: '120363012345678901', subject: 'Crew' }, [])])
	const groups = new GroupsService(port)
	const metadata = await groups.getGroupMetadata(GROUP)
	assert.equal(metadata.id, GROUP)
	assert.equal(metadata.subject, 'Crew')
})

// ---- HB-672 addendum 1 ------------------------------------------------------------

const makeNotifications = () => {
	const port = new FakePort()
	const bus = new TypedBus()
	const events = []
	bus.on('newsletter-participants.update', (payload) => events.push(payload))
	const service = new NotificationsService(port, bus)
	service.start()
	return { port, events, service }
}

test('HB-672 add.1: a newsletter participant change carries user, new_role and author', async () => {
	const { port, events } = makeNotifications()
	port.emitNode(
		'notification',
		node('notification', { from: CHANNEL, id: 'N-672A1', type: 'newsletter', participant: ACTOR }, [
			node('participant', { action: 'add', jid: '62877000222@s.whatsapp.net', role: 'admin' })
		])
	)
	await flush()
	assert.deepEqual(events, [
		{ jid: CHANNEL, action: 'add', user: '62877000222@s.whatsapp.net', new_role: 'admin', author: ACTOR }
	])
	assert.equal(port.sent.filter((entry) => entry.tag === 'ack').length, 0, 'no service ack; the core owns it')
})

test('HB-672 add.1 control: a bare participant change still emits only the fields the stanza carried', async () => {
	const { port, events } = makeNotifications()
	port.emitNode(
		'notification',
		node('notification', { from: CHANNEL, id: 'N-672A2', type: 'newsletter' }, [node('participant', { action: 'leave' })])
	)
	await flush()
	assert.deepEqual(events, [{ jid: CHANNEL, action: 'leave' }])
})

// ---- HB-707 addendum 2 --------------------------------------------------------------

test('HB-707 add.2: chatModify({ mute: undefined }) rejects instead of silently unmuting', async () => {
	const { chats, specs, events } = makeChats()
	await assert.rejects(() => chats.chatModify(PEER, { mute: undefined }), isInvalidRequest)
	assert.equal(specs.length, 0)
	assert.deepEqual(events, [])
})

test('HB-707 add.2 control: mute null still unmutes explicitly', async () => {
	const { chats, specs, events } = makeChats()
	await chats.chatModify(PEER, { mute: null })
	assert.equal(specs.length, 1)
	assert.deepEqual(Array.from(specs[0].actionInner), [0x08, 0x00])
	assert.deepEqual(events, [{ name: 'chats.update', payload: { chats: [{ id: PEER, muteEnd: null }] } }])
})

// ---- HB-754 (archive / pin / markRead facet) -----------------------------------------

test('HB-754: explicit undefined archive / pin / markRead keys count as absent and reject as no modification', async () => {
	for (const mod of [{ archive: undefined }, { pin: undefined }, { markRead: undefined }]) {
		const { chats, specs, events } = makeChats()
		await assert.rejects(() => chats.chatModify(PEER, mod), isInvalidRequest, `${JSON.stringify(mod)} must reject`)
		assert.equal(specs.length, 0)
		assert.deepEqual(events, [])
	}
})

test('HB-754: an undefined key mixed with a real key applies only the real key', async () => {
	const { chats, specs, events } = makeChats()
	await chats.chatModify(PEER, { archive: undefined, pin: true })
	assert.equal(specs.length, 1)
	assert.deepEqual(specs[0].index, ['pin_v1', PEER])
	assert.deepEqual(events, [{ name: 'chats.update', payload: { chats: [{ id: PEER, pinned: true }] } }])
})

test('HB-754 control: a defined archive key still applies', async () => {
	const { chats, specs, events } = makeChats()
	await chats.chatModify(PEER, { archive: true })
	assert.equal(specs.length, 1)
	assert.deepEqual(Array.from(specs[0].actionInner), [0x08, 0x01])
	assert.deepEqual(events, [{ name: 'chats.update', payload: { chats: [{ id: PEER, archived: true }] } }])
})

// ---- HB-752 ---------------------------------------------------------------------------

const chatstate = (attrs, childTag = 'composing') => node('chatstate', attrs, [node(childTag, {})])

const makePresenceReceiver = () => {
	const port = new FakePort()
	const bus = new TypedBus()
	const events = []
	bus.on('presence.update', (payload) => events.push(payload))
	const presence = new PresenceService(port, bus)
	presence.start()
	return { port, events, presence }
}

test('HB-752: a group chatstate without a participant emits no presence.update', () => {
	const { port, events } = makePresenceReceiver()
	port.emitNode('chatstate', chatstate({ from: GROUP }))
	port.emitNode('chatstate', chatstate({ from: GROUP, participant: '' }))
	assert.deepEqual(events, [])
})

test('HB-752 control: a group chatstate with a participant attributes the typing state to the participant', () => {
	const { port, events } = makePresenceReceiver()
	port.emitNode('chatstate', chatstate({ from: GROUP, participant: ACTOR }))
	assert.equal(events.length, 1)
	// HB-752 addendum 4: the chat slot names the group;
	// the presences key names the typer.
	assert.equal(events[0].id, GROUP)
	assert.equal(events[0].presences[ACTOR].lastKnownPresence, 'composing')
})

test('HB-752 control: a 1:1 chatstate without a participant still attributes to the sender', () => {
	const { port, events } = makePresenceReceiver()
	port.emitNode('chatstate', chatstate({ from: PEER }))
	assert.equal(events.length, 1)
	assert.equal(events[0].id, PEER)
	assert.equal(events[0].presences[PEER].lastKnownPresence, 'composing')
})
