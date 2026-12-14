// fix320-g42b.test.mjs — batch 3.0.20 group G42b (run-2746,
// focus 4 groups/chats/notifications) regressions:
//
//   HB-729 addendum 12 (item 602): settingUpdate silently ignored
//   an unrecognised setting key, so a typo'd key resolved as a
//   full success while only the recognised keys applied.
//   HB-851 addendum 4 (item 603): updateDescription accepted a
//   whitespace-only description (departed and emitted as fact)
//   and read '' as a wire delete while emitting description:''.
//   HB-912 addendum 6 (item 604): the description notification
//   never forwarded the description id, so the cache paired a
//   new body with the superseded id and the next edit chained
//   from a stale prev token.
//   HB-1004 addendum 170 (item 605): the create notification
//   emitted its parsed metadata object itself, then read the
//   chats.upsert fields from that same object — a listener
//   mutating the payload poisoned the chat row.
//   HB-672 addendum 6 (item 606): a blocklist item with an
//   unrecorded action emitted blocklist.update with no action —
//   a change announced with no direction stated.
//   HB-914 addendum 5 (item 607): a present-but-malformed invite
//   code read as inviteCode: null, the same value an absent code
//   uses for a revoked link.
//
// Trials mirror the run-2746 hunt probe facets and fail without
// their fix; controls pin the behaviour that must not change.
// Fully offline against fake ports and buses.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/bus.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'
import { GroupsService } from '../dist/esm/services/groups.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

const GROUP = '111@g.us'
const COMMUNITY = '120363000000000001@g.us'
const ACTOR = '628111@s.whatsapp.net'
const ME = '628999@s.whatsapp.net'

const isInvalidRequest = (err) => err instanceof KernelError && err.code === 'service/invalid-request'

const iq = (content = []) => ({ tag: 'iq', attrs: { type: 'result' }, content })
const groupNode = (id, subject = 'Subjek', extra = []) => ({
	tag: 'group',
	attrs: { id, subject, creator: ACTOR, creation: '1700000000' },
	content: [{ tag: 'participant', attrs: { jid: ACTOR, type: 'superadmin' } }, ...extra]
})
const descChild = (id, body) => ({
	tag: 'description',
	attrs: { id },
	content: [{ tag: 'body', attrs: {}, content: body }]
})
const childTag = (node) => node?.content?.[0]?.tag

class FakeQueryPort {
	constructor(handler) {
		this.handler = handler
		this.queries = []
	}
	async query(node) {
		this.queries.push(node)
		return this.handler(node, this.queries.length)
	}
	onNode() {
		return () => {}
	}
	sendNode() {}
	creds() {
		return { me: { id: ME } }
	}
}

class FakeNotifPort {
	constructor() {
		this.handlers = new Map()
	}
	onNode(tag, handler) {
		if (!this.handlers.has(tag)) {
			this.handlers.set(tag, new Set())
		}
		this.handlers.get(tag).add(handler)
		return () => this.handlers.get(tag).delete(handler)
	}
	inject(node) {
		for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
			handler(node)
		}
	}
	sendNode() {}
	async query() {
		throw new Error('unused')
	}
	creds() {
		return { me: { id: ME } }
	}
}

const notif = (attrs, content) => ({ tag: 'notification', attrs, content })
const groupNotif = (id, content) => notif({ from: GROUP, id, type: 'w:gp2', participant: ACTOR }, content)

// ---- HB-729 addendum 12: settingUpdate unknown keys --------------------------

test('HB-729 addendum 12: settingUpdate refuses an unrecognised key before any query (fix320-setting-unknown-key)', async () => {
	const port = new FakeQueryPort(() => iq([]))
	const bus = new TypedBus()
	const events = []
	bus.on('groups.update', (event) => events.push(event))
	const groups = new GroupsService(port, bus)

	// A valid key mixed with a typo used to apply the valid half
	// and resolve as a full success.
	await assert.rejects(() => groups.settingUpdate(GROUP, { restrict: true, announc: false }), isInvalidRequest)
	assert.equal(port.queries.length, 0, 'no query may depart for a setting carrying an unknown key')
	assert.equal(events.length, 0, 'nothing was applied, so nothing is announced')

	// An unknown key is refused even when its value is undefined —
	// the key itself is the caller's stated intent.
	await assert.rejects(() => groups.settingUpdate(GROUP, { announce: true, bogus: undefined }), isInvalidRequest)
	assert.equal(port.queries.length, 0)

	// Control: the three recorded keys still apply together.
	await groups.settingUpdate(GROUP, { announce: true, restrict: false, memberAddMode: 'admin' })
	assert.deepEqual(port.queries.map(childTag), ['announcement', 'unlocked', 'member_add_mode'])
	assert.deepEqual(events, [{ groups: [{ id: GROUP, announce: true, restrict: false, memberAddMode: 'admin' }] }])
	groups.dispose()
})

// ---- HB-851 addendum 4: blank descriptions -----------------------------------

test('HB-851 addendum 4: updateDescription refuses whitespace and declares the empty delete (fix320-description-blank)', async () => {
	const port = new FakeQueryPort((node) =>
		childTag(node) === 'query' ? iq([groupNode(GROUP, 'S', [descChild('D1', 'Lama')])]) : iq([])
	)
	const bus = new TypedBus()
	const events = []
	bus.on('groups.update', (event) => events.push(event))
	const groups = new GroupsService(port, bus)
	const descriptionSets = () => port.queries.filter((node) => childTag(node) === 'description')

	// Whitespace-only names no description (the updateSubject
	// judgement): refused at the boundary, no write departs.
	await assert.rejects(() => groups.updateDescription(GROUP, '   '), isInvalidRequest)
	assert.equal(descriptionSets().length, 0, 'a whitespace description must not reach the wire')
	assert.equal(events.length, 0)

	// The empty string is the recorded delete form: the wire
	// carries delete and the emit states no description, exactly
	// like the undefined form.
	await groups.updateDescription(GROUP, '')
	const deleteNode = descriptionSets().at(-1).content[0]
	assert.equal(deleteNode.attrs.delete, 'true')
	assert.equal(deleteNode.content, undefined, 'a delete carries no body')
	// HB-912 addendum 11 (batch 3.0.23): the delete emit now
	// states description: null, the merge's delete form.
	assert.deepEqual(events.at(-1), { groups: [{ id: GROUP, description: null }] }, 'the delete emit states description: null')

	// Controls: a real description still sets, undefined still deletes.
	await groups.updateDescription(GROUP, 'Baru')
	const setNode = descriptionSets().at(-1).content[0]
	assert.equal(new TextDecoder().decode(setNode.content[0].content), 'Baru')
	// HB-912 addendum 7 (G49): the set emit pairs the body
	// with the description id its own wire write issued.
	assert.deepEqual(events.at(-1), { groups: [{ id: GROUP, description: 'Baru', descriptionId: setNode.attrs.id }] })
	await groups.updateDescription(GROUP, undefined)
	assert.equal(descriptionSets().at(-1).content[0].attrs.delete, 'true')
	assert.deepEqual(events.at(-1), { groups: [{ id: GROUP, description: null }] })
	groups.dispose()
})

test('HB-851 addendum 4: communityUpdateDescription refuses whitespace and declares the empty delete (fix320-description-blank)', async () => {
	const communityNode = {
		tag: 'community',
		attrs: { id: '120363000000000001', subject: 'Kom' },
		content: [{ tag: 'participant', attrs: { jid: ACTOR } }, descChild('CD1', 'Lama')]
	}
	const port = new FakeQueryPort((node) => (childTag(node) === 'description' ? iq([]) : iq([communityNode])))
	const bus = new TypedBus()
	const events = []
	bus.on('groups.update', (event) => events.push(event))
	const communities = new CommunitiesService(port, bus)
	const descriptionSets = () => port.queries.filter((node) => childTag(node) === 'description')

	await assert.rejects(() => communities.communityUpdateDescription(COMMUNITY, '   '), isInvalidRequest)
	assert.equal(descriptionSets().length, 0, 'a whitespace description must not reach the wire')
	assert.equal(events.length, 0)

	await communities.communityUpdateDescription(COMMUNITY, '')
	assert.equal(descriptionSets().at(-1).content[0].attrs.delete, 'true')
	const deleteEmit = events.at(-1).groups[0]
	assert.equal(deleteEmit.id, COMMUNITY)
	// HB-912 addendum 9 (batch 3.0.22): the delete states
	// description: null explicitly, so a merging cache
	// clears the body instead of pairing it with the
	// deletion id.
	assert.equal(deleteEmit.description, null, 'the delete emit states the deletion explicitly')

	// Control: a real description still sets and is announced.
	await communities.communityUpdateDescription(COMMUNITY, 'Baru')
	assert.equal(new TextDecoder().decode(descriptionSets().at(-1).content[0].content[0].content), 'Baru')
	assert.equal(events.at(-1).groups[0].description, 'Baru')
})

// ---- HB-912 addendum 6: description id merge ---------------------------------

test('HB-912 addendum 6: a description notification forwards its id so the next edit chains from it (fix320-description-id-merge)', async () => {
	// Stateful fake server: a set moves the stored description, so
	// a refetch after the own edit serves the edited pair.
	const serverDesc = { id: 'D1', body: 'Lama' }
	const port = new FakeQueryPort((node) => {
		if (childTag(node) === 'query') {
			return iq([groupNode(GROUP, 'S', [descChild(serverDesc.id, serverDesc.body)])])
		}
		if (childTag(node) === 'description') {
			const set = node.content[0]
			if (set.attrs.delete === 'true') {
				serverDesc.id = 'D1'
				serverDesc.body = 'Lama'
			} else {
				serverDesc.id = set.attrs.id
				serverDesc.body = new TextDecoder().decode(set.content[0].content)
			}
		}
		return iq([])
	})
	const bus = new TypedBus()
	const events = []
	bus.on('groups.update', (event) => events.push(event))
	const groups = new GroupsService(port, bus)
	const notifPort = new FakeNotifPort()
	const notifications = new NotificationsService(notifPort, bus)
	notifications.start()

	const seeded = await groups.getGroupMetadata(GROUP)
	assert.equal(seeded.description, 'Lama')
	assert.equal(seeded.descriptionId, 'D1')

	// Another admin replaces the description: body and id move
	// together, in the emit and in the cache.
	notifPort.inject(groupNotif('N1', [descChild('D2', 'Baru')]))
	assert.deepEqual(events.at(-1), { groups: [{ id: GROUP, description: 'Baru', descriptionId: 'D2', author: ACTOR }] })
	const after = await groups.getGroupMetadata(GROUP)
	assert.equal(after.description, 'Baru')
	assert.equal(after.descriptionId, 'D2', 'the cache must not pair the new body with the superseded id')

	// The next own edit chains from the id the server last stated.
	await groups.updateDescription(GROUP, 'Ketiga')
	const setNode = port.queries.filter((node) => childTag(node) === 'description').at(-1).content[0]
	assert.equal(setNode.attrs.prev, 'D2')
	const thirdId = setNode.attrs.id
	const reseeded = await groups.getGroupMetadata(GROUP)
	assert.equal(reseeded.description, 'Ketiga')
	assert.equal(reseeded.descriptionId, thirdId)

	// Controls: a notification without an id, or with a malformed
	// one, updates the body and clears the standing id — the
	// pair is unknown, never the new body on the superseded
	// id (HB-912 addendum 10, batch 3.0.22).
	notifPort.inject(
		groupNotif('N2', [{ tag: 'description', attrs: {}, content: [{ tag: 'body', attrs: {}, content: 'Keempat' }] }])
	)
	assert.equal('descriptionId' in events.at(-1).groups[0], false)
	notifPort.inject(groupNotif('N3', [descChild('bad id!', 'Kelima')]))
	assert.equal('descriptionId' in events.at(-1).groups[0], false)
	const kept = await groups.getGroupMetadata(GROUP)
	assert.equal(kept.description, 'Kelima')
	assert.equal(kept.descriptionId, undefined)
	notifications.dispose()
	groups.dispose()
})

// ---- HB-1004 addendum 170: create emit aliasing ------------------------------

test('HB-1004 addendum 170: a groups.upsert listener cannot poison the chats.upsert that follows (fix320-notif-create-emit-copy)', async () => {
	const bus = new TypedBus()
	const chats = []
	bus.on('groups.upsert', (event) => {
		event.groups[0].subject = 'POISON'
		event.groups[0].id = '999@g.us'
		event.groups[0].participants.push({ id: 'evil@s.whatsapp.net' })
	})
	bus.on('chats.upsert', (event) => chats.push(event))
	const port = new FakeNotifPort()
	const notifications = new NotificationsService(port, bus)
	notifications.start()
	port.inject(groupNotif('N1', [{ tag: 'create', attrs: {}, content: [groupNode(GROUP, 'Asli')] }]))
	assert.deepEqual(chats, [{ chats: [{ id: GROUP, name: 'Asli', conversationTimestamp: 1700000000 }] }])
	notifications.dispose()

	// Control: without a mutating listener the same stanza states
	// the same chat row.
	const controlBus = new TypedBus()
	const controlChats = []
	controlBus.on('chats.upsert', (event) => controlChats.push(event))
	const controlPort = new FakeNotifPort()
	const control = new NotificationsService(controlPort, controlBus)
	control.start()
	controlPort.inject(groupNotif('N2', [{ tag: 'create', attrs: {}, content: [groupNode(GROUP, 'Asli')] }]))
	assert.deepEqual(controlChats, chats)
	control.dispose()
})

// ---- HB-672 addendum 6: directionless blocklist emits ------------------------

test('HB-672 addendum 6: a blocklist item with an unrecorded action states nothing (fix320-blocklist-action-emit)', async () => {
	const bus = new TypedBus()
	const events = []
	bus.on('blocklist.update', (event) => events.push(event))
	const port = new FakeNotifPort()
	const notifications = new NotificationsService(port, bus)
	notifications.start()
	const item = (jid, action) => ({
		tag: 'item',
		attrs: action === undefined ? { jid } : { jid, action }
	})
	const sync = (id, items) =>
		notif({ from: '@s.whatsapp.net', id, type: 'account_sync' }, [{ tag: 'blocklist', attrs: {}, content: items }])

	port.inject(
		sync('N1', [
			item('628111@s.whatsapp.net', 'bogus'),
			item('628222@s.whatsapp.net'),
			item('628333@s.whatsapp.net', 'block'),
			item('628444@s.whatsapp.net', 'unblock')
		])
	)
	assert.deepEqual(events, [
		{ blocklist: ['628333@s.whatsapp.net'], action: 'block' },
		{ blocklist: ['628444@s.whatsapp.net'], action: 'unblock' }
	])

	// A directionless entry must not spend the dedupe slot of the
	// recorded delta for the same user behind it.
	events.length = 0
	port.inject(sync('N2', [item('628555@s.whatsapp.net', 'bogus'), item('628555@s.whatsapp.net', 'block')]))
	assert.deepEqual(events, [{ blocklist: ['628555@s.whatsapp.net'], action: 'block' }])
	notifications.dispose()
})

// ---- HB-914 addendum 5: malformed invite codes -------------------------------

test('HB-914 addendum 5: a present-but-malformed invite code is not a revocation (fix320-invite-code-malformed)', async () => {
	const bus = new TypedBus()
	const events = []
	bus.on('groups.update', (event) => events.push(event))
	const port = new FakeNotifPort()
	const notifications = new NotificationsService(port, bus)
	notifications.start()
	const invite = (id, attrs) => groupNotif(id, [{ tag: 'invite', attrs }])

	// Present but malformed (space, whitespace-only, overlong):
	// the stanza states no revocation, so nothing is announced.
	port.inject(invite('N1', { code: 'bad code!' }))
	port.inject(invite('N2', { code: '  ' }))
	port.inject(invite('N3', { code: 'A'.repeat(300) }))
	assert.deepEqual(events, [])

	// Controls: an absent code still reports the revoked link,
	// and a recorded code still rides the update.
	port.inject(invite('N4', {}))
	assert.deepEqual(events, [{ groups: [{ id: GROUP, inviteCode: null, author: ACTOR }] }])
	port.inject(invite('N5', { code: 'AbCdEfGhIjKlMnOp' }))
	assert.deepEqual(events.at(-1), { groups: [{ id: GROUP, inviteCode: 'AbCdEfGhIjKlMnOp', author: ACTOR }] })
	notifications.dispose()
})
