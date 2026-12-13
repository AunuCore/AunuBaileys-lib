// fix322-g2-groups.test.mjs — batch 3.0.22 group G2 (groups
// roster/cache) regressions:
//
//   item 11 HB-912 add. 9: a community description delete paired
//     the cached body with the deletion id in GroupsService.
//   item 13 HB-795 add. 44: roster dedupe keyed on one id form,
//     so one person in PN and LID forms entered twice.
//   item 14 HB-849 add. 16: a roster identity field contradicting
//     the participant's own same-domain id surfaced as fact.
//   item 15 HB-897 add. 4: a stated size below the listed roster
//     surfaced verbatim.
//   item 46 HB-912 add. 10: a description merge without an id
//     paired the new body with the stale cached id.
//   item 47 HB-795 add. 45: the bulk write-sequence guard aliased
//     after cache eviction / tombstone pruning.
//   item 48 HB-914 add. 7: invite code="" read as absent and
//     fabricated a revocation.
//   item 79 HB-1004 add. 200: raw throws remained in focus-4
//     services (live bus.emit reads, favorites iteration, the
//     patcher call, the presence identity snapshot).
//   item 82 HB-795 add. 46: the primary device keyed differently
//     bare vs :0, and a device above uint16 passed.
//   item 84 HB-897 add. 5: creation/size/keyUpdateTime outside
//     the representable range surfaced as fact.
//   item 91 HB-852 add. 4: the groups outcome scan resolved
//     participant identity more narrowly than the roster.
//   item 94 HB-897 add. 6: the size fallback counted the
//     cap-truncated roster, and a budget-0 bulk record cached
//     as fact.
//
// Fully offline; fake ports only, real service paths.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/bus.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { ChatsService } from '../dist/esm/services/chats.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'
import { ContactsService } from '../dist/esm/services/contacts.js'
import { GroupsService } from '../dist/esm/services/groups.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'
import { PresenceService } from '../dist/esm/services/presence.js'

const GROUP = '111@g.us'
const ACTOR = '628111@s.whatsapp.net'
const ME = '628999@s.whatsapp.net'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}
const iq = (content = []) => node('iq', { type: 'result' }, content)
const childTag = (queried) => queried?.content?.[0]?.tag
const descChild = (id, body) => node('description', id === undefined ? {} : { id }, [node('body', {}, body)])
const participant = (attrs) => node('participant', attrs)
const groupNode = (id, subject = 'S', extra = [], attrs = {}) =>
	node('group', { id, subject, creator: ACTOR, creation: '1700000000', ...attrs }, [
		participant({ jid: ACTOR, type: 'superadmin' }),
		...extra
	])
const communityNode = (id, subject = 'S', extra = [], attrs = {}) =>
	node('community', { id, subject, creator: ACTOR, creation: '1700000000', ...attrs }, [
		participant({ jid: ACTOR, type: 'superadmin' }),
		...extra
	])

class FakeQueryPort {
	constructor(handler) {
		this.handler = handler
		this.queries = []
	}
	async query(queried) {
		this.queries.push(queried)
		return this.handler(queried, this.queries.length)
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
	inject(stanza) {
		for (const handler of [...(this.handlers.get(stanza.tag) ?? [])]) {
			handler(stanza)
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

const groupNotif = (id, content) => node('notification', { from: GROUP, id, type: 'w:gp2', participant: ACTOR }, content)
const tick = () => new Promise((resolve) => setImmediate(resolve))
const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

// ---- item 11: HB-912 addendum 9 ---------------------------------------------

test('HB-912 add. 9: a community description delete clears the cached body and pairs the deletion id', async () => {
	const serverDesc = { id: 'D1', body: 'Lama' }
	const port = new FakeQueryPort((queried) => {
		if (childTag(queried) === 'query') {
			return iq([
				groupNode('111', 'S', [descChild(serverDesc.id, serverDesc.body)]),
				communityNode('111', 'S', [descChild(serverDesc.id, serverDesc.body)])
			])
		}
		if (childTag(queried) === 'description') {
			const set = queried.content[0]
			serverDesc.id = set.attrs.id
			serverDesc.body = set.attrs.delete === 'true' ? undefined : new TextDecoder().decode(set.content[0].content)
		}
		return iq([])
	})
	const bus = new TypedBus()
	const groups = new GroupsService(port, bus)
	const communities = new CommunitiesService(port, bus)

	const seeded = await groups.getGroupMetadata(GROUP)
	assert.equal(seeded.description, 'Lama')
	assert.equal(seeded.descriptionId, 'D1')

	const deleteId = await communities.communityUpdateDescription(GROUP, undefined)
	const afterDelete = await groups.getGroupMetadata(GROUP)
	assert.equal(afterDelete.description, undefined, 'the deleted body must not survive in the cache')
	assert.equal(afterDelete.descriptionId, deleteId, 'the deletion id pairs with no body')

	// Control: a set still merges body and id together.
	const setId = await communities.communityUpdateDescription(GROUP, 'Baru')
	const afterSet = await groups.getGroupMetadata(GROUP)
	assert.equal(afterSet.description, 'Baru')
	assert.equal(afterSet.descriptionId, setId)

	// The explicit delete representation merges the same way.
	bus.emit('groups.update', { groups: [{ id: GROUP, description: null, descriptionId: 'D9' }] })
	const afterNull = await groups.getGroupMetadata(GROUP)
	assert.equal(afterNull.description, undefined)
	assert.equal(afterNull.descriptionId, 'D9')
	groups.dispose()
	communities.dispose()
})

// ---- item 46: HB-912 addendum 10 --------------------------------------------

test('HB-912 add. 10: a description merge without an id clears the stale cached id', async () => {
	const serverDesc = { id: 'D1', body: 'Lama' }
	const port = new FakeQueryPort((queried) => {
		if (childTag(queried) === 'query') {
			return iq([groupNode('111', 'S', [descChild(serverDesc.id, serverDesc.body)])])
		}
		if (childTag(queried) === 'description') {
			const set = queried.content[0]
			serverDesc.id = set.attrs.id
			serverDesc.body = new TextDecoder().decode(set.content[0].content)
		}
		return iq([])
	})
	const bus = new TypedBus()
	const groups = new GroupsService(port, bus)
	const notifPort = new FakeNotifPort()
	const notifications = new NotificationsService(notifPort, bus)
	notifications.start()

	await groups.getGroupMetadata(GROUP)

	// Body without an id: the pair is unknown, not body/D1.
	notifPort.inject(groupNotif('N1', [descChild(undefined, 'Baru')]))
	const noId = await groups.getGroupMetadata(GROUP)
	assert.equal(noId.description, 'Baru')
	assert.equal(noId.descriptionId, undefined, 'a body stated without an id must not keep the superseded id')

	// The next own edit chains from no prev rather than the stale D1.
	await groups.updateDescription(GROUP, 'Ketiga')
	const setNode = port.queries.filter((queried) => childTag(queried) === 'description').at(-1).content[0]
	assert.equal(setNode.attrs.prev, undefined)
	const reseeded = await groups.getGroupMetadata(GROUP)
	assert.equal(reseeded.description, 'Ketiga')
	assert.equal(reseeded.descriptionId, setNode.attrs.id)

	// Control: a stated id still pairs, and a malformed one clears again.
	notifPort.inject(groupNotif('N2', [descChild('D2', 'Keempat')]))
	const withId = await groups.getGroupMetadata(GROUP)
	assert.equal(withId.description, 'Keempat')
	assert.equal(withId.descriptionId, 'D2')
	notifPort.inject(groupNotif('N3', [descChild('bad id!', 'Kelima')]))
	const badId = await groups.getGroupMetadata(GROUP)
	assert.equal(badId.description, 'Kelima')
	assert.equal(badId.descriptionId, undefined)
	notifications.dispose()
	groups.dispose()
})

// ---- item 13: HB-795 addendum 44 --------------------------------------------

test('HB-795 add. 44: one person in PN and LID roster forms dedupes to one participant', async () => {
	const roster = [
		participant({ jid: '628777@s.whatsapp.net', lid: '777888@lid' }),
		participant({ jid: '777888@lid', phone_number: '628777', type: 'admin' }),
		participant({ jid: '628333@s.whatsapp.net' })
	]
	const port = new FakeQueryPort(() => iq([groupNode('111', 'S', roster), communityNode('111', 'S', roster)]))
	const groups = new GroupsService(port, new TypedBus())
	const communities = new CommunitiesService(port, new TypedBus())

	const meta = await groups.getGroupMetadata(GROUP)
	assert.equal(meta.participants.length, 3, 'the superadmin plus two distinct people')
	const merged = meta.participants.find((entry) => entry.id === '628777@s.whatsapp.net')
	assert.ok(merged, 'the first form wins as the participant id')
	assert.equal(merged.lid, '777888@lid')
	assert.equal(merged.phoneNumber, '628777@s.whatsapp.net')
	assert.equal(merged.admin, 'admin', 'fields from the cross-form entry merge in')

	const community = await communities.communityMetadata(GROUP)
	assert.equal(community.participants.length, 3, 'the community parser dedupes cross-form too')
	groups.dispose()
	communities.dispose()
})

// ---- item 14: HB-849 addendum 16 --------------------------------------------

test('HB-849 add. 16: a roster identity field contradicting its own same-domain id is omitted', async () => {
	const roster = [
		participant({ jid: '111222@lid', lid: '999888@lid' }),
		participant({ jid: '628111@s.whatsapp.net', phone_number: '628222' }),
		participant({ jid: '333444@lid', lid: '333444@lid', phone_number: '628555' }),
		participant({ jid: '628666@s.whatsapp.net', phone_number: '628666', lid: '777888@lid' })
	]
	const port = new FakeQueryPort(() => iq([groupNode('111', 'S', roster)]))
	const groups = new GroupsService(port, new TypedBus())
	const meta = await groups.getGroupMetadata(GROUP)
	const byId = new Map(meta.participants.map((entry) => [entry.id, entry]))

	assert.equal(byId.get('111222@lid')?.lid, undefined, 'a lid contradicting the lid id names someone else')
	assert.equal(byId.get('628111@s.whatsapp.net')?.phoneNumber, undefined, 'a phone_number contradicting the PN id names someone else')
	// Controls: consistent same-domain fields and cross-domain pairings stand.
	assert.equal(byId.get('333444@lid')?.lid, '333444@lid')
	assert.equal(byId.get('333444@lid')?.phoneNumber, '628555@s.whatsapp.net')
	assert.equal(byId.get('628666@s.whatsapp.net')?.phoneNumber, '628666@s.whatsapp.net')
	assert.equal(byId.get('628666@s.whatsapp.net')?.lid, '777888@lid')
	groups.dispose()
})

// ---- item 15: HB-897 addendum 4 ---------------------------------------------

test('HB-897 add. 4: a stated size below the listed roster floors to the roster count', async () => {
	const three = [participant({ jid: '628222@s.whatsapp.net' }), participant({ jid: '628333@s.whatsapp.net' })]
	const port = new FakeQueryPort((queried) => {
		const bare = String(queried.attrs.to).split('@')[0]
		if (bare === '111') {
			return iq([groupNode('111', 'S', three, { size: '1' })])
		}
		if (bare === '222') {
			return iq([groupNode('222', 'S', three, { size: '50' })])
		}
		return iq([communityNode('333', 'S', three, { size: '2' })])
	})
	const groups = new GroupsService(port, new TypedBus())
	const communities = new CommunitiesService(port, new TypedBus())

	assert.equal((await groups.getGroupMetadata('111@g.us')).size, 3, 'size 1 with three listed participants is impossible')
	assert.equal((await groups.getGroupMetadata('222@g.us')).size, 50, 'a stated size above the roster stands')
	assert.equal((await communities.communityMetadata('333@g.us')).size, 3, 'the community parser floors too')
	groups.dispose()
	communities.dispose()
})

// ---- item 47: HB-795 addendum 45 --------------------------------------------

test('HB-795 add. 45: the bulk guard does not alias after eviction resets a sequence', async () => {
	const subjects = new Map([['111', 'OLD'], ['222', 'B'], ['333', 'C']])
	let resolveBulk
	const bulkGate = new Promise((resolve) => {
		resolveBulk = resolve
	})
	const port = new FakeQueryPort(async (queried) => {
		if (childTag(queried) === 'participating') {
			await bulkGate
			return iq([node('groups', {}, [groupNode('111', 'STALE')])])
		}
		const bare = String(queried.attrs.to).split('@')[0]
		return iq([groupNode(bare, subjects.get(bare) ?? 'S')])
	})
	const groups = new GroupsService(port, new TypedBus(), { metadataCacheSize: 2 })

	await groups.getGroupMetadata('111@g.us')
	const bulk = groups.fetchAllParticipating()
	await tick()

	subjects.set('111', 'NEW')
	await groups.getGroupMetadata('111@g.us', { fresh: true })
	await groups.getGroupMetadata('222@g.us')
	await groups.getGroupMetadata('333@g.us') // evicts 111
	subjects.set('111', 'NEW2')
	await groups.getGroupMetadata('111@g.us', { fresh: true })

	resolveBulk()
	const data = await bulk
	assert.equal(data['111@g.us']?.subject, 'NEW2', 'the pre-fetch bulk record must not overwrite the refetched entry')
	assert.equal((await groups.getGroupMetadata('111@g.us')).subject, 'NEW2')
	groups.dispose()
})

test('HB-795 add. 45: the bulk guard does not alias after tombstone pruning', async () => {
	let resolveBulk
	const bulkGate = new Promise((resolve) => {
		resolveBulk = resolve
	})
	const port = new FakeQueryPort(async (queried) => {
		if (childTag(queried) === 'participating') {
			await bulkGate
			return iq([node('groups', {}, [groupNode('111', 'STALE')])])
		}
		return iq([groupNode('111', 'FRESH')])
	})
	const bus = new TypedBus()
	const groups = new GroupsService(port, bus)

	const bulk = groups.fetchAllParticipating()
	await tick()
	groups.invalidateGroupMetadata('111@g.us')
	for (let i = 0; i < 4110; i += 1) {
		bus.emit('groups.update', { groups: [{ id: `${120363100000000 + i}@g.us`, subject: 'X' }] })
	}

	resolveBulk()
	const data = await bulk
	assert.equal(data['111@g.us'], undefined, 'a record predating the invalidation must not land after its tombstone is pruned')
	assert.equal((await groups.getGroupMetadata('111@g.us')).subject, 'FRESH', 'the next read refetches instead of serving the stale record')
	groups.dispose()
})

// ---- item 48: HB-914 addendum 7 ---------------------------------------------

test('HB-914 add. 7: a present-but-empty invite code states no revocation', async () => {
	const bus = new TypedBus()
	const events = []
	bus.on('groups.update', (event) => events.push(event))
	const notifPort = new FakeNotifPort()
	const notifications = new NotificationsService(notifPort, bus)
	notifications.start()

	notifPort.inject(groupNotif('N1', [node('invite', { code: '' })]))
	assert.equal(events.length, 0, 'code="" is present-but-malformed, not a revocation')

	// Controls: a truly absent code revokes, a clean code states itself.
	notifPort.inject(groupNotif('N2', [node('invite', {})]))
	assert.equal(events.at(-1)?.groups[0].inviteCode, null)
	notifPort.inject(groupNotif('N3', [node('invite', { code: 'ABC123' })]))
	assert.equal(events.at(-1)?.groups[0].inviteCode, 'ABC123')
	notifications.dispose()
})

// ---- item 82: HB-795 addendum 46 --------------------------------------------

test('HB-795 add. 46: the primary device keys once bare or :0, and a device above uint16 is refused', async () => {
	const updates = []
	const notifPort = new FakeNotifPort()
	const notifications = new NotificationsService(notifPort, new TypedBus(), {
		onDevicesUpdate: (update) => updates.push(update)
	})
	notifications.start()
	notifPort.inject(
		node('notification', { from: ACTOR, id: 'D1', type: 'devices' }, [
			node('add', {}, [
				node('device', { jid: '628111@s.whatsapp.net' }),
				node('device', { jid: '628111:0@s.whatsapp.net' }),
				node('device', { jid: '628111:70000@s.whatsapp.net' }),
				node('device', { jid: '628111:5@s.whatsapp.net' }),
				node('device', { jid: '628111:05@s.whatsapp.net' })
			])
		])
	)
	assert.deepEqual(updates[0]?.devices, ['628111@s.whatsapp.net', '628111:5@s.whatsapp.net'])
	notifications.dispose()
})

// ---- item 84: HB-897 addendum 5 ---------------------------------------------

test('HB-897 add. 5: creation, size and keyUpdateTime outside the representable range state nothing', async () => {
	const huge = '9007199254740991'
	const keyNode = (keyUpdateTime) =>
		node('encryption_keys', {}, [node('group_encryption_key', { key_id: '7', key_update_time: keyUpdateTime }, new Uint8Array([1, 2, 3]))])
	const port = new FakeQueryPort((queried) => {
		if (childTag(queried) === 'sub_groups') {
			return iq([
				node('sub_groups', {}, [
					node('group', { id: '444', subject: 'Sub', creation: huge, size: huge }),
					node('group', { id: '555', subject: 'Ok', creation: '1700000000', size: '42' })
				])
			])
		}
		const bare = String(queried.attrs.to).split('@')[0]
		if (bare === '111') {
			return iq([groupNode('111', 'S', [keyNode(huge)], { creation: huge, size: huge })])
		}
		if (bare === '222') {
			return iq([groupNode('222', 'S', [keyNode('1700000000')], { creation: '4102444800', size: '1000000' })])
		}
		if (bare === '333') {
			return iq([groupNode('333', 'S', [], { creation: '4102444801' })])
		}
		return iq([groupNode('666', 'S', [node('linked_parent', { jid: '111@g.us' })])])
	})
	const groups = new GroupsService(port, new TypedBus())
	const communities = new CommunitiesService(port, new TypedBus())

	const outOfRange = await groups.getGroupMetadata('111@g.us')
	assert.equal(outOfRange.creation, undefined, 'a creation stamp beyond the epoch ceiling is not a stated fact')
	assert.equal(outOfRange.size, 1, 'an out-of-range size falls back to the roster count')
	assert.equal(outOfRange.encryptionKeys, undefined, 'a key stamped beyond the epoch ceiling is not usable key material')

	const atCeiling = await groups.getGroupMetadata('222@g.us')
	assert.equal(atCeiling.creation, 4102444800)
	assert.equal(atCeiling.size, 1000000)
	assert.equal(atCeiling.encryptionKeys?.groupEncryptionKey.keyUpdateTime, 1700000000)

	assert.equal((await groups.getGroupMetadata('333@g.us')).creation, undefined)

	const linked = await communities.communityFetchLinkedGroups('666@g.us')
	assert.equal(linked.linkedGroups[0]?.creation, undefined)
	assert.equal(linked.linkedGroups[0]?.size, undefined)
	assert.equal(linked.linkedGroups[1]?.creation, 1700000000)
	assert.equal(linked.linkedGroups[1]?.size, 42)
	groups.dispose()
	communities.dispose()
})

// ---- item 91: HB-852 addendum 4 ---------------------------------------------

test('HB-852 add. 4: an outcome naming a participant by phone_number or lid earns its stated status', async () => {
	const port = new FakeQueryPort((queried) => {
		if (childTag(queried) === 'add') {
			return iq([
				node('add', {}, [
					participant({ phone_number: '628111', error: '403' }),
					participant({ lid: '123456@lid', error: '404' }),
					participant({ jid: '628222@s.whatsapp.net' })
				])
			])
		}
		return iq([])
	})
	const groups = new GroupsService(port, new TypedBus())
	const outcomes = await groups.participantsUpdate(
		GROUP,
		['628111@s.whatsapp.net', '123456@lid', '628222@s.whatsapp.net'],
		'add'
	)
	const byJid = new Map(outcomes.map((entry) => [entry.jid, entry.status]))
	assert.equal(byJid.get('628111@s.whatsapp.net'), '403', 'a phone_number outcome is a stated rejection, not missing')
	assert.equal(byJid.get('123456@lid'), '404')
	assert.equal(byJid.get('628222@s.whatsapp.net'), '200')
	groups.dispose()
})

// ---- item 94: HB-897 addendum 6 ---------------------------------------------

test('HB-897 add. 6: the size fallback counts unique participants seen beyond the roster cap', async () => {
	const many = []
	for (let i = 0; i < 1500; i += 1) {
		many.push(participant({ jid: `${100000000 + i}@s.whatsapp.net` }))
	}
	const port = new FakeQueryPort((queried) => {
		const bare = String(queried.attrs.to).split('@')[0]
		if (bare === '111') {
			return iq([groupNode('111', 'S', many)])
		}
		if (bare === '222') {
			return iq([groupNode('222', 'S', many, { size: '1200' })])
		}
		return iq([communityNode('333', 'S', many)])
	})
	const groups = new GroupsService(port, new TypedBus())
	const communities = new CommunitiesService(port, new TypedBus())

	const capped = await groups.getGroupMetadata('111@g.us')
	assert.equal(capped.participants.length, 1024)
	assert.equal(capped.size, 1501, 'the fallback counts the seen roster (1500 plus the superadmin), not the truncated one')
	assert.equal((await groups.getGroupMetadata('222@g.us')).size, 1501, 'a stated size below the seen roster floors to it')
	assert.equal((await communities.communityMetadata('333@g.us')).size, 1501)
	groups.dispose()
	communities.dispose()
})

test('HB-897 add. 6: a budget-exhausted bulk record is not cached as a complete roster', async () => {
	const bulkGroups = []
	for (let g = 0; g < 65; g += 1) {
		const roster = []
		for (let i = 0; i < 1024; i += 1) {
			roster.push(participant({ jid: `${100000000 + g * 10000 + i}@s.whatsapp.net` }))
		}
		bulkGroups.push(node('group', { id: `${1000 + g}`, subject: `G${g}` }, roster))
	}
	const tail = '1064@g.us'
	let tailQueries = 0
	const port = new FakeQueryPort((queried) => {
		if (childTag(queried) === 'participating') {
			return iq([node('groups', {}, bulkGroups)])
		}
		tailQueries += 1
		return iq([
			groupNode('1064', 'Tail', [participant({ jid: '628222@s.whatsapp.net' }), participant({ jid: '628333@s.whatsapp.net' })])
		])
	})
	const groups = new GroupsService(port, new TypedBus())
	const data = await groups.fetchAllParticipating()
	assert.equal(data[tail]?.participants.length, 0, 'the shared budget is exhausted by the tail group')
	assert.equal(data[tail]?.size, 1024, 'its size still counts the seen roster')

	const refetched = await groups.getGroupMetadata(tail)
	assert.equal(tailQueries, 1, 'the truncated bulk record was not cached as fact')
	assert.equal(refetched.participants.length, 3)
	groups.dispose()
})

// ---- item 79: HB-1004 addendum 200 ------------------------------------------

const hostileEmitBus = () => {
	const events = []
	const bus = {
		emit(event, payload) {
			events.push([event, payload])
		},
		on() {
			return () => {}
		}
	}
	return { bus, events }
}
const turnEmitHostile = (bus) => {
	Object.defineProperty(bus, 'emit', {
		get() {
			throw new Error('hostile emit getter')
		}
	})
}

test('HB-1004 add. 200: chats, contacts and notifications emit through the construction-time bus slot', async () => {
	// Chats: the patch lands, then the emit must not re-read a hostile getter.
	const chatBus = hostileEmitBus()
	let applied = 0
	const chats = new ChatsService(new FakeQueryPort(() => iq([])), chatBus.bus, {
		applyPatch: async () => {
			applied += 1
		}
	})
	turnEmitHostile(chatBus.bus)
	await chats.chatModify('628111@s.whatsapp.net', { archive: true })
	assert.equal(applied, 1)
	assert.equal(chatBus.events.length, 1, 'the bound emit still delivered')

	// Contacts: the query lands, then the emit must not die raw.
	const contactBus = hostileEmitBus()
	const contacts = new ContactsService(new FakeQueryPort(() => iq([])), contactBus.bus)
	turnEmitHostile(contactBus.bus)
	await contacts.updateBlockStatus('628111@s.whatsapp.net', 'block')
	assert.equal(contactBus.events.length, 1)

	// Notifications: one hostile read must not drop the stanza's later children.
	const notifBus = hostileEmitBus()
	const notifPort = new FakeNotifPort()
	const notifications = new NotificationsService(notifPort, notifBus.bus)
	notifications.start()
	turnEmitHostile(notifBus.bus)
	notifPort.inject(groupNotif('N1', [node('subject', { subject: 'Baru' }), node('announcement', {})]))
	await tick()
	assert.equal(notifBus.events.length, 2, 'both children emitted through the bound slot')
	notifications.dispose()
})

test('HB-1004 add. 200: a throwing favorites iterator is a structured refusal', async () => {
	let applied = 0
	const chats = new ChatsService(new FakeQueryPort(() => iq([])), new TypedBus(), {
		applyPatch: async () => {
			applied += 1
		}
	})
	const hostile = new Proxy(['628111@s.whatsapp.net'], {
		get(target, prop, receiver) {
			if (prop === Symbol.iterator) {
				throw new Error('hostile iterator')
			}
			return Reflect.get(target, prop, receiver)
		}
	})
	await assert.rejects(() => chats.addToFavorites(hostile), hasCode('service/invalid-request'))
	assert.equal(applied, 0, 'no patch departs for an unreadable list')
})

test('HB-1004 add. 200: a synchronously throwing patcher surfaces as service/app-state-provider-failed', async () => {
	const chats = new ChatsService(new FakeQueryPort(() => iq([])), new TypedBus(), {
		applyPatch() {
			throw new Error('patcher boom')
		}
	})
	await assert.rejects(
		() => chats.chatModify('628111@s.whatsapp.net', { archive: true }),
		hasCode('service/app-state-provider-failed')
	)
})

test('HB-1004 add. 200: a throwing presence identity getter is service/not-authenticated', async () => {
	const sent = []
	const throwingMe = (field) => {
		const me = { id: ME, name: 'Aunu' }
		Object.defineProperty(me, field, {
			get() {
				throw new Error('hostile identity getter')
			}
		})
		return me
	}
	const portWith = (me) => ({
		onNode: () => () => {},
		sendNode: (stanza) => sent.push(stanza),
		creds: () => ({ me }),
		query: async () => iq([])
	})

	const idHostile = new PresenceService(portWith(throwingMe('id')), new TypedBus())
	await assert.rejects(() => idHostile.sendPresenceUpdate('available'), hasCode('service/not-authenticated'))
	await assert.rejects(
		() => idHostile.sendPresenceUpdate('composing', '628111@s.whatsapp.net'),
		hasCode('service/not-authenticated')
	)

	const nameHostile = new PresenceService(portWith(throwingMe('name')), new TypedBus())
	await assert.rejects(() => nameHostile.sendPresenceUpdate('available'), hasCode('service/not-authenticated'))
	assert.equal(sent.length, 0, 'no stanza departs without a readable identity')
})
