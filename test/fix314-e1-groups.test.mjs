// fix314-e1-groups.test.mjs — Batch E1 regression tests for
// release 3.0.14 (groups / communities / chats / contacts /
// appstate):
// - HB-849 add. 3: empty/whitespace group ids normalized to the
//   group server address and the query departed there.
// - HB-849 add. 4: whitespace / '@g.us' community ids passed
//   normalizeId; the wire parser fabricated the same ids.
// - HB-865 add. 3: community mutators succeeded silently, leaving
//   the group metadata cache stale forever after an own write.
// - HB-1005: inviteExpiration was only finite-checked, so -5 /
//   1.5 / 1e21 departed verbatim as the wire attribute.
// - HB-1007: group response identity was never checked against
//   the request; unrequested participant outcomes were emitted
//   as applied.
// - HB-795 add. 7: a duplicated id in one bulk response staled
//   itself — return, cache and emit gave three answers.
// - HB-912 add. 2: mergeGroupUpdate merged any typeof-number
//   ephemeralDuration (NaN / negative / fractional / huge).
// - HB-672 add. 5: an update with no mergeable field (picture
//   delete { id }) still bumped the cache sequence and retired
//   an in-flight fetch's ticket.
// - HB-1004: batch methods sliced the caller's live array after
//   each await, so mid-flight mutation sent unvalidated elements
//   or silently dropped validated ones.
// - HB-1004 add. 16: settingUpdate / chatModify mute+star /
//   communityAcceptInviteV4 / addOrEditContact re-read caller
//   fields after validation; flipping getters reversed or
//   retargeted the operation.
// - HB-1004 add. 30: list-element getters flipped between the
//   validation read and the wire read at six list sites.
// - HB-1004 add. 44: mergeGroupUpdate / participant listener /
//   appstate spec + resync snapshot re-read getter fields after
//   their guards, writing wrong-typed values into the cache and
//   storing a corrupted collection state.
// Fully offline, against fake SessionPorts.

import assert from 'node:assert/strict'
import test from 'node:test'
import { hkdfSync } from 'node:crypto'

import { TypedBus } from '../dist/esm/bus/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { AppStatePatcher } from '../dist/esm/services/appstate.js'
import { ChatsService } from '../dist/esm/services/chats.js'
import { CommunitiesService, parseCommunityNode } from '../dist/esm/services/communities.js'
import { ContactsService } from '../dist/esm/services/contacts.js'
import { GroupsService } from '../dist/esm/services/groups.js'


// HB-593 add. 9 (3.0.28): resync adoption judges hash/index-map
// coherence, so fixtures carrying entries must fold their hash
// the way the patcher does. HB-1035 add. 49 (3.0.29): that fold
// is the wire LT construction — HKDF-SHA256 expansion under the
// recorded info string, summed limb-wise little-endian. The
// previous HMAC-block/big-endian oracle folds the fill-8 MAC to
// jeWuAk/z... where the donor construction gives FS6VcYz7...,
// so adoption rightly refused the stale fixture hash.
const foldHash = (macs) => {
	const out = Buffer.alloc(128)
	for (const mac of macs) {
		const expanded = Buffer.from(hkdfSync('sha256', mac, new Uint8Array(0), Buffer.from('WhatsApp Patch Integrity', 'utf8'), 128))
		for (let limb = 0; limb < 64; limb++) {
			out.writeUInt16LE((out.readUInt16LE(limb * 2) + expanded.readUInt16LE(limb * 2)) & 0xffff, limb * 2)
		}
	}
	return new Uint8Array(out)
}

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const iqResult = (content, attrs = {}) => node('iq', { type: 'result', ...attrs }, content)

const groupNode = (id, subject, participants = [], extra = []) =>
	node('group', { id, subject }, [...participants.map((jid) => node('participant', { jid })), ...extra])

class FakePort {
	constructor(responder) {
		this.queries = []
		this.responder = responder
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
	}

	sendNode() {}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		return this.responder(queriedNode, this.queries.length)
	}

	onNode() {
		return () => {}
	}

	state() {
		return 'registered'
	}
}

const childTag = (queriedNode) => queriedNode.content?.[0]?.tag

/** A value whose getter returns `first` once, then `later` forever. */
const flipping = (first, later) => {
	let reads = 0
	return () => (reads++ === 0 ? first : later)
}

const getterObject = (spec) => {
	const object = {}
	for (const [key, read] of Object.entries(spec)) {
		Object.defineProperty(object, key, { enumerable: true, get: read })
	}

	return object
}

/** An array whose element 0 flips after the first read. */
const flippingElement = (first, later, rest = []) => {
	const array = [first, ...rest]
	const read = flipping(first, later)
	Object.defineProperty(array, '0', { enumerable: true, configurable: true, get: read })
	return array
}

// ---- HB-849 add. 3 ------------------------------------------------------------

test('HB-849 add. 3: empty/whitespace/server group ids are refused before any query', async () => {
	const port = new FakePort(() => iqResult([]))
	const groups = new GroupsService(port)
	await assert.rejects(groups.getGroupMetadata(''), hasCode('service/invalid-request'))
	await assert.rejects(groups.leaveGroup(' '), hasCode('service/invalid-request'))
	await assert.rejects(groups.updateSubject('@g.us', 'x'), hasCode('service/invalid-request'))
	await assert.rejects(groups.getGroupMetadata('\t'), hasCode('service/invalid-request'))
	assert.equal(port.queries.length, 0)
	// Control: a bare id still normalizes and the leave child carries it.
	await groups.leaveGroup('111')
	assert.equal(port.queries.length, 1)
	assert.equal(port.queries[0].attrs.to, 'g.us')
	assert.equal(port.queries[0].content[0].content[0].attrs.id, '111@g.us')
})

// ---- HB-849 add. 4 ------------------------------------------------------------

test('HB-849 add. 4: whitespace/server community ids are refused; parser and listing skip them', async () => {
	const port = new FakePort((queriedNode) => {
		if (childTag(queriedNode) === 'query') {
			return iqResult([groupNode('111@g.us', 'Community')])
		}

		return iqResult([
			node('sub_groups', {}, [node('group', { id: ' ', subject: 'Ghost' }), node('group', { id: '@g.us', subject: 'Server' }), node('group', { id: '456', subject: 'Linked' })])
		])
	})
	const communities = new CommunitiesService(port)
	await assert.rejects(communities.communityMetadata(' '), hasCode('service/invalid-request'))
	await assert.rejects(communities.communityLeave('@g.us'), hasCode('service/invalid-request'))
	assert.equal(port.queries.length, 0)
	assert.throws(() => parseCommunityNode(node('community', { id: ' ', subject: 'Ghost' })), hasCode('communities/invalid-response'))
	const linked = await communities.communityFetchLinkedGroups('111')
	assert.deepEqual(
		linked.linkedGroups.map((entry) => entry.id),
		['456@g.us']
	)
})

// ---- HB-865 add. 3 ------------------------------------------------------------

test('HB-865 add. 3: community mutators emit and keep the group cache coherent', async () => {
	let subject = 'Old Subject'
	const port = new FakePort((queriedNode) => {
		const tag = childTag(queriedNode)
		if (tag === 'query') {
			return iqResult([groupNode('111@g.us', subject, ['6281281@s.whatsapp.net'])])
		}

		if (tag === 'add') {
			return iqResult([node('add', {}, [node('participant', { jid: '6282282@s.whatsapp.net' })])])
		}

		return iqResult([])
	})
	const bus = new TypedBus()
	const events = []
	bus.on('groups.update', (payload) => events.push(['groups.update', payload]))
	bus.on('group-participants.update', (payload) => events.push(['group-participants.update', payload]))
	const groups = new GroupsService(port, bus)
	const communities = new CommunitiesService(port, bus)

	const before = await groups.getGroupMetadata('111')
	assert.equal(before.subject, 'Old Subject')
	const metadataQueries = () => port.queries.filter((query) => childTag(query) === 'query').length
	assert.equal(metadataQueries(), 1)

	subject = 'New Subject'
	await communities.communityUpdateSubject('111', 'New Subject')
	assert.ok(events.some(([name, payload]) => name === 'groups.update' && payload.groups[0].subject === 'New Subject'))
	const afterSubject = await groups.getGroupMetadata('111')
	assert.equal(afterSubject.subject, 'New Subject')
	assert.equal(metadataQueries(), 1, 'merged subject needs no refetch')

	await communities.communityParticipantsUpdate('111', ['6282282@s.whatsapp.net'], 'add')
	assert.ok(events.some(([name]) => name === 'group-participants.update'))
	await groups.getGroupMetadata('111')
	assert.equal(metadataQueries(), 2, 'roster change drops the cached entry')

	await communities.communityLeave('111')
	await groups.getGroupMetadata('111')
	assert.equal(metadataQueries(), 3, 'leave drops the cached entry')
})

// ---- HB-1005 ------------------------------------------------------------------

test('HB-1005: inviteExpiration must be a non-negative safe integer', async () => {
	const port = new FakePort(() => iqResult([], { from: '111@g.us' }))
	const communities = new CommunitiesService(port)
	for (const inviteExpiration of [-5, 1.5, 1e21]) {
		await assert.rejects(
			communities.communityAcceptInviteV4({ chat: '6281281@s.whatsapp.net' }, { groupJid: '111@g.us', inviteCode: 'code', inviteExpiration }),
			hasCode('service/invalid-request')
		)
	}

	assert.equal(port.queries.length, 0)
	const from = await communities.communityAcceptInviteV4(
		{ chat: '6281281@s.whatsapp.net' },
		{ groupJid: '111@g.us', inviteCode: 'code', inviteExpiration: 1893456000 }
	)
	assert.equal(from, '111@g.us')
	assert.equal(port.queries[0].content[0].attrs.expiration, '1893456000')
})

// ---- HB-1007 ------------------------------------------------------------------

test('HB-1007: metadata for another group is refused and never cached', async () => {
	let answerId = '999@g.us'
	const port = new FakePort(() => iqResult([groupNode(answerId, answerId === '999@g.us' ? 'Other' : 'Mine')]))
	const groups = new GroupsService(port)
	await assert.rejects(groups.getGroupMetadata('111'), hasCode('groups/invalid-response'))
	answerId = '111@g.us'
	const metadata = await groups.getGroupMetadata('111')
	assert.equal(metadata.subject, 'Mine')
	assert.equal(port.queries.length, 2, 'the mismatched answer was not cached under the request')
})

test('HB-1007: unrequested participant outcomes earn no outcome and no emit', async () => {
	const port = new FakePort(() =>
		iqResult([
			node('add', {}, [
				node('participant', { jid: '6286289@s.whatsapp.net' }),
				node('participant', { jid: '6281281@s.whatsapp.net', error: '403' })
			])
		])
	)
	const bus = new TypedBus()
	const events = []
	bus.on('group-participants.update', (payload) => events.push(payload))
	const groups = new GroupsService(port, bus)
	const outcomes = await groups.participantsUpdate('111@g.us', ['6281281@s.whatsapp.net'], 'add')
	assert.deepEqual(outcomes, [{ jid: '6281281@s.whatsapp.net', status: '403' }])
	assert.equal(events.length, 0)
})

// ---- HB-795 add. 7 ------------------------------------------------------------

test('HB-795 add. 7: duplicated bulk id — first copy wins in return, cache and emit', async () => {
	const port = new FakePort(() =>
		iqResult([
			node('groups', {}, [groupNode('111@g.us', 'First'), groupNode('111@g.us', 'Second'), groupNode('222@g.us', 'Other')])
		])
	)
	const bus = new TypedBus()
	const emitted = []
	bus.on('groups.update', (payload) => emitted.push(...payload.groups.map((group) => group.subject)))
	const groups = new GroupsService(port, bus)
	const data = await groups.fetchAllParticipating()
	assert.equal(data['111@g.us'].subject, 'First')
	assert.deepEqual(emitted.sort(), ['First', 'Other'])
	const cached = await groups.getGroupMetadata('111')
	assert.equal(cached.subject, 'First')
	assert.equal(port.queries.length, 1, 'cache hit, no refetch')
})

// ---- HB-912 add. 2 ------------------------------------------------------------

test('HB-912 add. 2: invalid ephemeralDuration values never merge into the cache', async () => {
	const port = new FakePort(() =>
		iqResult([groupNode('111@g.us', 'Group', [], [node('ephemeral', { expiration: '86400' })])])
	)
	const bus = new TypedBus()
	const groups = new GroupsService(port, bus)
	const before = await groups.getGroupMetadata('111')
	assert.equal(before.ephemeralDuration, 86400)
	for (const ephemeralDuration of [NaN, -5, 1.5, 1e21]) {
		bus.emit('groups.update', { groups: [{ id: '111@g.us', ephemeralDuration }] })
		const after = await groups.getGroupMetadata('111')
		assert.equal(after.ephemeralDuration, 86400)
	}

	bus.emit('groups.update', { groups: [{ id: '111@g.us', ephemeralDuration: 3600 }] })
	assert.equal((await groups.getGroupMetadata('111')).ephemeralDuration, 3600)
})

// ---- HB-672 add. 5 ------------------------------------------------------------

test('HB-672 add. 5: an update with no mergeable field leaves the fetch ticket alone', async () => {
	let releaseFetch
	const port = new FakePort((queriedNode, count) => {
		if (count === 1) {
			return iqResult([groupNode('111@g.us', 'Old')])
		}

		return new Promise((resolve) => {
			releaseFetch = () => resolve(iqResult([groupNode('111@g.us', 'Fetched')]))
		})
	})
	const bus = new TypedBus()
	const groups = new GroupsService(port, bus)
	assert.equal((await groups.getGroupMetadata('111')).subject, 'Old')
	const fetching = groups.getGroupMetadata('111', { fresh: true })
	// Picture-delete shape: groups.update carrying only { id }.
	bus.emit('groups.update', { groups: [{ id: '111@g.us' }] })
	releaseFetch()
	assert.equal((await fetching).subject, 'Fetched')
	assert.equal((await groups.getGroupMetadata('111')).subject, 'Fetched')
	assert.equal(port.queries.length, 2, 'the fetch result reached the cache')
})

// ---- HB-1004 (parent) ---------------------------------------------------------

test('HB-1004: participantsUpdate snapshots the caller array across batches', async () => {
	const participants = Array.from({ length: 1025 }, (_, index) => `628${index}@s.whatsapp.net`)
	const port = new FakePort((queriedNode, count) => {
		if (count === 1) {
			participants.length = 1024
		}

		const batch = queriedNode.content[0].content.map((entry) => node('participant', { jid: entry.attrs.jid }))
		return iqResult([node('add', {}, batch)])
	})
	const groups = new GroupsService(port)
	const outcomes = await groups.participantsUpdate('111@g.us', participants, 'add')
	assert.equal(port.queries.length, 2)
	assert.equal(outcomes.length, 1025)
})

test('HB-1004: favoritesPatch snapshots the caller array across batches', async () => {
	const jids = Array.from({ length: 257 }, (_, index) => `628${index}@s.whatsapp.net`)
	const patches = []
	const patcher = {
		applyPatch: async (spec) => {
			patches.push(spec)
			if (patches.length === 1) {
				jids.length = 256
			}
		}
	}
	const bus = new TypedBus()
	const emittedSizes = []
	bus.on('chats.update', (payload) => emittedSizes.push(payload.chats.length))
	const chats = new ChatsService(new FakePort(() => iqResult([])), bus, patcher)
	await chats.addToFavorites(jids)
	assert.equal(patches.length, 2)
	assert.deepEqual(emittedSizes, [256, 1])
})

test('HB-1004: onWhatsApp snapshots the caller array across batches', async () => {
	const numbers = Array.from({ length: 257 }, (_, index) => `6281000${index}`)
	const port = new FakePort((queriedNode, count) => {
		if (count === 1) {
			numbers.length = 256
		}

		const users = queriedNode.content[0].content[1].content.map((user) => {
			const phone = user.content[0].content
			return node('user', { jid: `${phone.replace(/\D/g, '')}@s.whatsapp.net` }, [node('contact', { type: 'in' }, phone)])
		})
		return iqResult([node('usync', {}, [node('list', {}, users)])])
	})
	const contacts = new ContactsService(port)
	const results = await contacts.onWhatsApp(numbers)
	assert.equal(port.queries.length, 2)
	assert.equal(results.length, 257)
})

// ---- HB-1004 add. 16 ----------------------------------------------------------

test('HB-1004 add. 16: settingUpdate uses the validated snapshot, not flipped getters', async () => {
	const port = new FakePort(() => iqResult([]))
	const bus = new TypedBus()
	const events = []
	bus.on('groups.update', (payload) => events.push(payload))
	const groups = new GroupsService(port, bus)
	const setting = getterObject({ announce: flipping(false, 'false') })
	await groups.settingUpdate('111@g.us', setting)
	assert.equal(port.queries[0].content[0].tag, 'not_announcement')
	assert.equal(events[0].groups[0].announce, false)
})

test('HB-1004 add. 16: chatModify mute/star use the validated snapshot', async () => {
	const patches = []
	const patcher = { applyPatch: async (spec) => { patches.push(spec) } } // fix1994: void ack; push() number is a refused primitive ack
	const bus = new TypedBus()
	const events = []
	bus.on('chats.update', (payload) => events.push(payload))
	const chats = new ChatsService(new FakePort(() => iqResult([])), bus, patcher)
	const muteEnd = 1893456000
	await chats.chatModify('6281281@s.whatsapp.net', getterObject({ mute: flipping(muteEnd, null) }))
	assert.equal(events[0].chats[0].muteEnd, muteEnd)
	assert.notDeepEqual([...patches[0].actionInner], [0x08, 0x00], 'mute-on was sent, not unmute')

	const star = getterObject({ messageId: flipping('MSG1', ''), starred: () => true })
	await chats.chatModify('6281281@s.whatsapp.net', { star })
	assert.equal(patches[1].index[2], 'MSG1')
})

test('HB-1004 add. 16: communityAcceptInviteV4 uses the validated snapshot', async () => {
	const port = new FakePort(() => iqResult([], { from: '111@g.us' }))
	const communities = new CommunitiesService(port)
	const key = getterObject({ chat: flipping('6281281@s.whatsapp.net', '') })
	const inviteMessage = getterObject({
		groupJid: flipping('111@g.us', '999@g.us'),
		inviteCode: flipping('code', ''),
		inviteExpiration: flipping(1893456000, 'bogus')
	})
	await communities.communityAcceptInviteV4(key, inviteMessage)
	assert.equal(port.queries[0].attrs.to, '111@g.us')
	assert.equal(port.queries[0].content[0].attrs.code, 'code')
	assert.equal(port.queries[0].content[0].attrs.expiration, '1893456000')
	assert.equal(port.queries[0].content[0].attrs.admin, '6281281@s.whatsapp.net')
})

test('HB-1004 add. 16: addOrEditContact uses the validated name snapshot', async () => {
	const patches = []
	const patcher = { applyPatch: async (spec) => { patches.push(spec) } } // fix1994: void ack; push() number is a refused primitive ack
	const bus = new TypedBus()
	const events = []
	bus.on('contacts.upsert', (payload) => events.push(payload))
	const contacts = new ContactsService(new FakePort(() => iqResult([])), bus, patcher)
	const contact = getterObject({ fullName: flipping('Alice', ''), firstName: flipping('Al', '') })
	await contacts.addOrEditContact('6281281@s.whatsapp.net', contact)
	assert.equal(events[0].contacts[0].name, 'Alice')
	assert.ok(Buffer.from(patches[0].actionInner).includes(Buffer.from('Alice')))
})

// ---- HB-1004 add. 30 ----------------------------------------------------------

test('HB-1004 add. 30: list element getters cannot flip between validation and wire', async () => {
	// createGroup
	const createPort = new FakePort(() => iqResult([groupNode('111@g.us', 'Group')]))
	const groups = new GroupsService(createPort)
	await groups.createGroup('Group', flippingElement('6281281@s.whatsapp.net', ''))
	assert.equal(createPort.queries[0].content[0].content[0].attrs.jid, '6281281@s.whatsapp.net')

	// participantsUpdate
	const updatePort = new FakePort(() => iqResult([node('add', {}, [node('participant', { jid: '6281281@s.whatsapp.net' })])]))
	await new GroupsService(updatePort).participantsUpdate('111@g.us', flippingElement('6281281@s.whatsapp.net', '628999@s.whatsapp.net'), 'add')
	assert.equal(updatePort.queries[0].content[0].content[0].attrs.jid, '6281281@s.whatsapp.net')

	// communityParticipantsUpdate + communityCreateGroup
	const communityPort = new FakePort((queriedNode) => {
		if (childTag(queriedNode) === 'create') {
			return iqResult([groupNode('222@g.us', 'Sub')])
		}

		return iqResult([node('add', {}, [node('participant', { jid: '6281281@s.whatsapp.net' })])])
	})
	const communities = new CommunitiesService(communityPort)
	await communities.communityParticipantsUpdate('111@g.us', flippingElement('6281281@s.whatsapp.net', ''), 'add')
	assert.equal(communityPort.queries[0].content[0].content[0].attrs.jid, '6281281@s.whatsapp.net')
	await communities.communityCreateGroup('Sub', flippingElement('6281281@s.whatsapp.net', ''), '111@g.us')
	assert.equal(communityPort.queries[1].content[0].content[0].attrs.jid, '6281281@s.whatsapp.net')

	// favorites
	const patches = []
	const bus = new TypedBus()
	const emitted = []
	bus.on('chats.update', (payload) => emitted.push(...payload.chats.map((chat) => chat.id)))
	const chats = new ChatsService(new FakePort(() => iqResult([])), bus, { applyPatch: async (spec) => { patches.push(spec) } }) // fix1994: void ack; push() number is a refused primitive ack
	await chats.addToFavorites(flippingElement('6281281@s.whatsapp.net', ''))
	assert.deepEqual(emitted, ['6281281@s.whatsapp.net'])

	// onWhatsApp
	const contactsPort = new FakePort((queriedNode) => {
		const users = queriedNode.content[0].content[1].content.map((user) => {
			const phone = user.content[0].content
			return node('user', { jid: `${phone.replace(/\D/g, '')}@s.whatsapp.net` }, [node('contact', { type: 'in' }, phone)])
		})
		return iqResult([node('usync', {}, [node('list', {}, users)])])
	})
	const results = await new ContactsService(contactsPort).onWhatsApp(flippingElement('628111', ''))
	assert.deepEqual(results, [{ jid: '628111@s.whatsapp.net', exists: true }])
})

// ---- HB-1004 add. 44 ----------------------------------------------------------

test('HB-1004 add. 44: merge and participant listener snapshot flipping getters once', async () => {
	const port = new FakePort((queriedNode) => iqResult([groupNode(queriedNode.attrs.to, 'Cached')]))
	const bus = new TypedBus()
	const groups = new GroupsService(port, bus)
	await groups.getGroupMetadata('111')
	await groups.getGroupMetadata('999')
	assert.equal(port.queries.length, 2)

	const update = getterObject({
		id: flipping('111@g.us', '999@g.us'),
		subject: flipping('Merged', 42),
		announce: flipping(true, 'false'),
		ephemeralDuration: flipping(3600, 'bogus'),
		memberAddMode: flipping('all_member', 'bogus')
	})
	bus.emit('groups.update', { groups: [update] })
	const merged = await groups.getGroupMetadata('111')
	assert.equal(merged.subject, 'Merged')
	assert.equal(merged.announce, true)
	assert.equal(merged.ephemeralDuration, 3600)
	assert.equal(merged.memberAddMode, 'all_member')
	assert.equal((await groups.getGroupMetadata('999')).subject, 'Cached')

	const payload = getterObject({ id: flipping('111@g.us', '999@g.us') })
	bus.emit('group-participants.update', payload)
	await groups.getGroupMetadata('111')
	assert.equal(port.queries.length, 3, 'the named group was invalidated')
	await groups.getGroupMetadata('999')
	assert.equal(port.queries.length, 3, 'the flipped-to group was not')
})

test('HB-1004 add. 44: appstate spec and resync snapshot flipping getters once', async () => {
	const keys = {
		keyId: new Uint8Array(4).fill(1),
		indexKey: new Uint8Array(32).fill(2),
		valueEncryptionKey: new Uint8Array(32).fill(3),
		valueMacKey: new Uint8Array(32).fill(4),
		snapshotMacKey: new Uint8Array(32).fill(5),
		patchMacKey: new Uint8Array(32).fill(6)
	}
	const port = new FakePort(() => iqResult([]))
	const patcher = new AppStatePatcher(port, { keys: () => keys })

	const index = flippingElement('archive', 42, ['6281281@s.whatsapp.net'])
	const spec = getterObject({
		collection: flipping('regular_low', 'regular_high'),
		index: () => index,
		apiVersion: () => 3,
		operation: () => 'SET',
		actionField: () => 17,
		actionInner: () => new Uint8Array([0x08, 0x01]),
		timestampMs: flipping(1893456000000, NaN),
		deviceIndex: flipping(3, -7)
	})
	const built = patcher.buildPatchNode(spec)
	assert.equal(built.tag, 'iq')
	assert.equal(built.content[0].content[0].attrs.name, 'regular_low')

	const snapshot = getterObject({
		version: flipping(5, -9),
		hash: flipping(foldHash([new Uint8Array(32).fill(8)]), new Uint8Array(4)),
		indexValueMap: flipping(new Map([['a', new Uint8Array(32).fill(8)]]), 'bogus')
	})
	patcher.resyncCollection('regular_low', snapshot)
	const state = patcher.collectionState('regular_low')
	assert.equal(state.version, 5)
	assert.equal(state.hash.length, 128)
	assert.equal(state.indexValueMap.size, 1)
	// The next patch folds over the adopted state without a raw RangeError.
	const next = patcher.buildPatchNode({
		collection: 'regular_low',
		index: ['archive', '6281281@s.whatsapp.net'],
		apiVersion: 3,
		operation: 'SET',
		actionField: 17,
		actionInner: new Uint8Array([0x08, 0x01])
	})
	assert.equal(next.tag, 'iq')
})
