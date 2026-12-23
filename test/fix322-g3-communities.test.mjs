// fix322-g3-communities.test.mjs — 3.0.22 regression tests, group G3
// (communities/contacts/blocklist): queue items 77, 78, 80, 81, 83,
// 85, 86, 87, 88, 89, 90, 92, 95. Fully offline; fake ports only,
// every case drives a real service path.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'
import { ContactsService } from '../dist/esm/services/contacts.js'
import { GroupsService } from '../dist/esm/services/groups.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}
const iqResult = (content, attrs = {}) => node('iq', { type: 'result', ...attrs }, content)
const hasCode = (code) => (error) => error?.code === code
const junk = (count) => Array.from({ length: count }, () => node('junk', {}))

class FakePort {
	constructor(responder = () => iqResult([])) {
		this.responder = responder
		this.queries = []
		this.handlers = new Map()
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
	}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		return this.responder(queriedNode, this.queries.length)
	}

	onNode(tag, handler) {
		if (!this.handlers.has(tag)) {
			this.handlers.set(tag, new Set())
		}

		this.handlers.get(tag).add(handler)
		return () => this.handlers.get(tag).delete(handler)
	}

	sendNode() {}

	creds() {
		return { me: this.me, registrationId: 42 }
	}

	state() {
		return 'registered'
	}

	get signal() {
		return undefined
	}

	get identity() {
		return undefined
	}

	emitNode(tag, incoming) {
		for (const handler of [...(this.handlers.get(tag) ?? [])]) {
			handler(incoming)
		}
	}
}

const groupNode = (id, subject, children = []) =>
	node('group', { id, subject, creator: '628111@s.whatsapp.net', creation: '1700000000', size: '1' }, [
		node('participant', { jid: '628111@s.whatsapp.net', type: 'superadmin' }),
		...children
	])

const communityNode = (id, subject, children = []) =>
	node('community', { id, subject, creator: '628111@s.whatsapp.net', creation: '1700000000', size: '1' }, [
		node('participant', { jid: '628111@s.whatsapp.net', type: 'superadmin' }),
		...children
	])

// ---- 77: HB-591 addendum 10 ---------------------------------------------------

test('HB-591 add. 10: an unrecorded contact type earns no verified verdict', async () => {
	const answer = (typeAttrs) =>
		iqResult([
			node('usync', {}, [
				node('list', {}, [node('user', { jid: '628111@s.whatsapp.net' }, [node('contact', typeAttrs, '+628111')])])
			])
		])
	for (const typeAttrs of [{ type: 'pending' }, {}, { type: 'IN' }]) {
		const contacts = new ContactsService(new FakePort(() => answer(typeAttrs)))
		const results = await contacts.onWhatsApp(['628111'])
		assert.deepEqual(results, [{ jid: '628111@s.whatsapp.net', exists: false, verified: false }], `type ${JSON.stringify(typeAttrs)} is unverified, not a verified false`)
	}

	const inContacts = new ContactsService(new FakePort(() => answer({ type: 'in' })))
	assert.deepEqual(await inContacts.onWhatsApp(['628111']), [{ jid: '628111@s.whatsapp.net', exists: true }])
	const outContacts = new ContactsService(new FakePort(() => answer({ type: 'out' })))
	assert.deepEqual(await outContacts.onWhatsApp(['628111']), [{ jid: '628111@s.whatsapp.net', exists: false }])
})

test('HB-591 add. 10: an unrecorded-type entry does not consume the verdict of a later recorded one', async () => {
	const port = new FakePort(() =>
		iqResult([
			node('usync', {}, [
				node('list', {}, [
					node('user', { jid: '628111@s.whatsapp.net' }, [node('contact', { type: 'pending' }, '+628111')]),
					node('user', { jid: '628111@s.whatsapp.net' }, [node('contact', { type: 'in' }, '+628111')])
				])
			])
		])
	)
	const results = await new ContactsService(port).onWhatsApp(['628111'])
	assert.deepEqual(results, [{ jid: '628111@s.whatsapp.net', exists: true }])
})

// ---- 78: HB-1004 addendum 201 -------------------------------------------------

test('HB-1004 add. 201: a listener mutating the blocklist.set payload cannot rewrite the return value', async () => {
	const bus = new TypedBus()
	bus.on('blocklist.set', (payload) => {
		payload.blocklist.push('628999@s.whatsapp.net')
		payload.blocklist.splice(0, 1)
	})
	const port = new FakePort(() => iqResult([node('list', {}, [node('item', { jid: '628111@s.whatsapp.net' })])]))
	const returned = await new ContactsService(port, bus).fetchBlocklist()
	assert.deepEqual(returned, ['628111@s.whatsapp.net'])
	bus.dispose()
})

// ---- 80: HB-849 addendum 17 ---------------------------------------------------

test('HB-849 add. 17: updateBlockStatus refuses non-digit and over-cap userparts before any query', async () => {
	const port = new FakePort()
	const contacts = new ContactsService(port)
	await assert.rejects(contacts.updateBlockStatus('abc@s.whatsapp.net', 'block'), hasCode('service/invalid-request'))
	await assert.rejects(contacts.updateBlockStatus('9'.repeat(100), 'block'), hasCode('service/invalid-request'))
	await assert.rejects(contacts.updateBlockStatus(`${'9'.repeat(100)}@s.whatsapp.net`, 'unblock'), hasCode('service/invalid-request'))
	assert.equal(port.queries.length, 0, 'no iq departed for a ghost target')
	await contacts.updateBlockStatus('628111@s.whatsapp.net', 'block')
	assert.equal(port.queries.length, 1)
	assert.equal(port.queries[0].content[0].attrs.jid, '628111@s.whatsapp.net')
})

test('HB-849 add. 17: fetchBlocklist drops non-digit and over-cap items from return and emit', async () => {
	const bus = new TypedBus()
	const emits = []
	bus.on('blocklist.set', (payload) => emits.push(payload))
	const port = new FakePort(() =>
		iqResult([
			node('list', {}, [
				node('item', { jid: 'abc@s.whatsapp.net' }),
				node('item', { jid: `${'9'.repeat(100)}@s.whatsapp.net` }),
				node('item', { jid: '628111@s.whatsapp.net' })
			])
		])
	)
	const returned = await new ContactsService(port, bus).fetchBlocklist()
	assert.deepEqual(returned, ['628111@s.whatsapp.net'])
	assert.deepEqual(emits.at(-1).blocklist, ['628111@s.whatsapp.net'])
	bus.dispose()
})

// ---- 81: HB-849 addendum 18 ---------------------------------------------------

test('HB-849 add. 18: a bare over-cap picture target is refused like its qualified spelling', async () => {
	const port = new FakePort(() => iqResult([]))
	const contacts = new ContactsService(port)
	await assert.rejects(contacts.profilePictureUrl('9'.repeat(100)), hasCode('service/invalid-request'))
	await assert.rejects(contacts.profilePictureUrl(`1${'0'.repeat(32)}`), hasCode('service/invalid-request'))
	assert.equal(port.queries.length, 0)
	await contacts.profilePictureUrl('000628111')
	assert.equal(port.queries.length, 1)
	assert.equal(port.queries[0].attrs.target, '628111@s.whatsapp.net', 'the stripped in-cap spelling still departs')
})

test('HB-849 add. 18: a bare over-cap community participant is refused before any stanza', async () => {
	const port = new FakePort(() => iqResult([node('add', {}, [node('participant', { jid: '628111@s.whatsapp.net' })])]))
	const communities = new CommunitiesService(port)
	await assert.rejects(communities.communityParticipantsUpdate('111@g.us', ['9'.repeat(100)], 'add'), hasCode('service/invalid-request'))
	assert.equal(port.queries.length, 0)
	const outcomes = await communities.communityParticipantsUpdate('111@g.us', ['628111'], 'add')
	assert.deepEqual(outcomes, [{ jid: '628111@s.whatsapp.net', status: '200' }])
})

// ---- 83: HB-859 addendum 1 ----------------------------------------------------

const makeNotifications = (options) => {
	const port = new FakePort()
	const bus = new TypedBus()
	const events = []
	bus.on('creds.update', (payload) => events.push(payload))
	const service = new NotificationsService(port, bus, options)
	service.start()
	return { port, events, service, bus }
}
const accountSync = (id, attrs) => node('notification', { from: 's.whatsapp.net', id, t: '1700000000', type: 'account_sync' }, [node('disappearing_mode', attrs)])
const flush = async () => {
	await new Promise((resolve) => setImmediate(resolve))
	await new Promise((resolve) => setImmediate(resolve))
}

test('HB-859 add. 1: a present-but-empty or over-ceiling t states no disappearing mode', async () => {
	const modes = []
	const { port, events, service, bus } = makeNotifications({ onDisappearingMode: (duration, t) => modes.push([duration, t]) })
	port.emitNode('notification', accountSync('N-1', { duration: '86400', t: '' }))
	port.emitNode('notification', accountSync('N-2', { duration: '86400', t: '9007199254740991' }))
	port.emitNode('notification', accountSync('N-3', { duration: '86400', t: '8640000000001' }))
	await flush()
	assert.deepEqual(modes, [], 'no epoch was fabricated or surfaced past the ceiling')
	assert.deepEqual(events, [])
	service.dispose()
	bus.dispose()
})

test('HB-859 add. 1 control: absent t keeps the 0 default and an at-ceiling t still states', async () => {
	const modes = []
	const { port, events, service, bus } = makeNotifications({ onDisappearingMode: (duration, t) => modes.push([duration, t]) })
	port.emitNode('notification', accountSync('N-4', { duration: '86400' }))
	// HB-974 addendum 44 (batch 3.0.23): the disappearing-mode t
	// ceiling aligns to the recorded epoch ceiling 4102444800.
	port.emitNode('notification', accountSync('N-5', { duration: '86400', t: '4102444800' }))
	await flush()
	assert.deepEqual(modes, [
		[86400, 0],
		[86400, 4102444800]
	])
	assert.equal(events.length, 2)
	service.dispose()
	bus.dispose()
})

// ---- 85: HB-982 addendum 108 --------------------------------------------------

test('HB-982 add. 108: the community response scan stops at the examined budget', async () => {
	const tail = new CommunitiesService(new FakePort(() => iqResult([...junk(9000), communityNode('111', 'TailMeta')])))
	await assert.rejects(tail.communityMetadata('111@g.us'), hasCode('communities/invalid-response'))

	const control = new CommunitiesService(new FakePort(() => iqResult([...junk(100), communityNode('111', 'NearMeta')])))
	assert.equal((await control.communityMetadata('111@g.us')).subject, 'NearMeta')
})

test('HB-982 add. 108: junk children spend the group node parse budget', async () => {
	const description = node('description', { id: 'd1' }, [node('body', {}, 'HelloDesc')])
	const tail = new GroupsService(new FakePort(() => iqResult([groupNode('12345', 'S', [...junk(9000), description])])))
	const tailMeta = await tail.getGroupMetadata('12345@g.us')
	assert.equal(tailMeta.description, undefined, 'the description behind the budget is not surfaced')
	tail.dispose()

	const control = new GroupsService(new FakePort(() => iqResult([groupNode('12345', 'S', [...junk(100), description])])))
	assert.equal((await control.getGroupMetadata('12345@g.us')).description, 'HelloDesc')
	control.dispose()
})

test('HB-982 add. 108: junk children spend the outcome scan budgets', async () => {
	const tailInner = new GroupsService(
		new FakePort(() => iqResult([node('add', {}, [...junk(9000), node('participant', { jid: '628111@s.whatsapp.net' })])]))
	)
	assert.deepEqual(await tailInner.participantsUpdate('111@g.us', ['628111@s.whatsapp.net'], 'add'), [
		{ jid: '628111@s.whatsapp.net', status: 'missing' }
	])
	tailInner.dispose()

	const control = new GroupsService(
		new FakePort(() => iqResult([node('add', {}, [...junk(100), node('participant', { jid: '628111@s.whatsapp.net' })])]))
	)
	assert.deepEqual(await control.participantsUpdate('111@g.us', ['628111@s.whatsapp.net'], 'add'), [
		{ jid: '628111@s.whatsapp.net', status: '200' }
	])
	control.dispose()

	const tailOuter = new GroupsService(
		new FakePort(() => iqResult([...junk(9000), node('add', {}, [node('participant', { jid: '628111@s.whatsapp.net' })])]))
	)
	await assert.rejects(tailOuter.participantsUpdate('111@g.us', ['628111@s.whatsapp.net'], 'add'), hasCode('groups/invalid-response'))
	tailOuter.dispose()
})

test('HB-982 add. 108: junk children spend the bulk scan budgets', async () => {
	const tailGroups = new GroupsService(new FakePort(() => iqResult([node('groups', {}, [...junk(20_000), groupNode('12345', 'Tail')])])))
	assert.deepEqual(await tailGroups.fetchAllParticipating(), {})
	tailGroups.dispose()

	const controlGroups = new GroupsService(new FakePort(() => iqResult([node('groups', {}, [...junk(100), groupNode('12345', 'Near')])])))
	assert.equal((await controlGroups.fetchAllParticipating())['12345@g.us'].subject, 'Near')
	controlGroups.dispose()

	const tailCommunities = new CommunitiesService(new FakePort(() => iqResult([node('communities', {}, [...junk(20_000), communityNode('111', 'Tail')])])))
	assert.deepEqual(await tailCommunities.communityFetchAllParticipating(), {})

	const controlCommunities = new CommunitiesService(new FakePort(() => iqResult([node('communities', {}, [...junk(100), communityNode('111', 'Near')])])))
	assert.equal((await controlCommunities.communityFetchAllParticipating())['111@g.us'].subject, 'Near')
})

test('HB-982 add. 108: approval attrs are enumerated under a budget, not materialised whole', async () => {
	let reads = 0
	const attrs = {}
	// HB-849 add. 36: a record needs its jid to surface at all;
	// enumerate it first so the budget prefix carries it.
	Object.defineProperty(attrs, 'jid', { enumerable: true, get: () => '628111@s.whatsapp.net' })
	for (let index = 0; index < 5000; index += 1) {
		Object.defineProperty(attrs, `k${index}`, {
			enumerable: true,
			get() {
				reads += 1
				return 'v'
			}
		})
	}

	const port = new FakePort(() => iqResult([node('membership_approval_requests', {}, [node('membership_approval_request', attrs)])]))
	const records = await new CommunitiesService(port).communityRequestParticipantsList('111@g.us')
	assert.equal(records.length, 1)
	// Batch 3.1.1 amendment (fix1760): jid ahead of the cap,
	// so jid + 64 budgeted optional attrs.
	assert.equal(Object.keys(records[0]).length, 65)
	assert.ok(reads <= 100, `only the examined prefix was read, got ${reads} value reads`)
})

// ---- 86: HB-1004 addendum 202 -------------------------------------------------

test('HB-1004 add. 202: the bulk community parse keys on the pinned id, not a flipped getter', async () => {
	let idReads = 0
	const flippingAttrs = { subject: 'Ay', creator: '628111@s.whatsapp.net', creation: '1700000000', size: '1' }
	Object.defineProperty(flippingAttrs, 'id', {
		enumerable: true,
		get() {
			idReads += 1
			return idReads === 1 ? '111' : '222'
		}
	})
	const flipping = { tag: 'community', attrs: flippingAttrs, content: [node('participant', { jid: '628111@s.whatsapp.net' })] }
	const port = new FakePort(() => iqResult([node('communities', {}, [flipping, communityNode('222', 'Bee')])]))
	const data = await new CommunitiesService(port).communityFetchAllParticipating()
	assert.deepEqual(Object.keys(data).sort(), ['111@g.us', '222@g.us'])
	assert.equal(data['111@g.us'].subject, 'Ay')
	assert.equal(data['222@g.us'].subject, 'Bee')
})

// ---- 87: HB-1004 addendum 203 -------------------------------------------------

const lengthThrowing = (entries) =>
	new Proxy(entries, {
		get(target, prop, receiver) {
			if (prop === 'length') {
				throw new Error('length boom')
			}

			return Reflect.get(target, prop, receiver)
		}
	})
const iteratorThrowing = (entries) => {
	const copy = [...entries]
	Object.defineProperty(copy, Symbol.iterator, {
		value() {
			throw new Error('iterator boom')
		}
	})
	return copy
}

test('HB-1004 add. 203: throwing host length/iterator reads take the structured refusal', async () => {
	const groups = new GroupsService(new FakePort())
	await assert.rejects(groups.createGroup('S', lengthThrowing(['628111@s.whatsapp.net'])), hasCode('service/invalid-request'))
	await assert.rejects(groups.createGroup('S', iteratorThrowing(['628111@s.whatsapp.net'])), hasCode('service/invalid-request'))
	await assert.rejects(groups.participantsUpdate('111@g.us', lengthThrowing(['628111@s.whatsapp.net']), 'add'), hasCode('service/invalid-request'))
	await assert.rejects(groups.participantsUpdate('111@g.us', iteratorThrowing(['628111@s.whatsapp.net']), 'add'), hasCode('service/invalid-request'))
	groups.dispose()

	const communities = new CommunitiesService(new FakePort())
	await assert.rejects(communities.communityParticipantsUpdate('111@g.us', lengthThrowing(['628111@s.whatsapp.net']), 'add'), hasCode('service/invalid-request'))
	await assert.rejects(communities.communityParticipantsUpdate('111@g.us', iteratorThrowing(['628111@s.whatsapp.net']), 'add'), hasCode('service/invalid-request'))
})

test('HB-1004 add. 203: a hostile metadataCacheSize still takes the structured refusal', async () => {
	for (const size of [Object.create(null), { toString() { throw new Error('toString boom') } }]) {
		assert.throws(() => new GroupsService(new FakePort(), undefined, { metadataCacheSize: size }), hasCode('service/invalid-request'))
	}
})

// ---- 88 + 95: HB-1018 addendum 92 / HB-849 addendum 19 -------------------------

test('HB-1018 add. 92 + HB-849 add. 19: blank and non-user approval jids surface no ghost requester', async () => {
	const entries = [
		{ jid: '', t: '1' },
		{ jid: '', t: '1' },
		{ jid: ' ', t: '2' },
		{ jid: '' },
		{ jid: '628111@s.whatsapp.net', t: '3' },
		{ jid: '628111:5@s.whatsapp.net', t: '3' },
		{ jid: '123@newsletter', t: '4' },
		{ jid: 'abc@s.whatsapp.net', t: '5' },
		{ jid: '628222@s.whatsapp.net', t: '6' },
		{ t: '7' }
	].map((attrs) => node('membership_approval_request', attrs))
	const port = new FakePort(() => iqResult([node('membership_approval_requests', {}, entries)]))
	const records = await new CommunitiesService(port).communityRequestParticipantsList('111@g.us')
	// HB-849 addendum 36 supersedes the requesterless surfacing:
	// a record whose jid does not name a user is omitted whole.
	assert.deepEqual(records, [{ jid: '628111@s.whatsapp.net', t: '3' }, { jid: '628222@s.whatsapp.net', t: '6' }])
})

// ---- 89: HB-1005 addendum 1 ---------------------------------------------------

test('HB-1005 add. 1: a stated inviteExpiration of 0 departs as expiration="0"', async () => {
	const port = new FakePort(() => iqResult([], { from: '111@g.us' }))
	const communities = new CommunitiesService(port)
	await communities.communityAcceptInviteV4({ chat: '628111@s.whatsapp.net' }, { groupJid: '111@g.us', inviteCode: 'code', inviteExpiration: 0 })
	assert.equal(port.queries[0].content[0].attrs.expiration, '0')
	await communities.communityAcceptInviteV4({ chat: '628111@s.whatsapp.net' }, { groupJid: '111@g.us', inviteCode: 'code' })
	assert.equal('expiration' in port.queries[1].content[0].attrs, false, 'an absent expiration stays absent')
})

// ---- 90: HB-914 addendum 8 ----------------------------------------------------

test('HB-914 add. 8: a present-but-empty jid is a malformed success, not a jid-less verdict', async () => {
	const withResult = (content) => new GroupsService(new FakePort(() => iqResult(content)))
	const emptyJoined = withResult([node('group', { jid: '' })])
	await assert.rejects(emptyJoined.acceptInviteWithStatus('CODE1'), hasCode('groups/invalid-response'))
	emptyJoined.dispose()

	const emptyPending = withResult([node('membership_approval_request', { jid: '' })])
	await assert.rejects(emptyPending.acceptInviteWithStatus('CODE1'), hasCode('groups/invalid-response'))
	emptyPending.dispose()

	const absentJoined = withResult([node('group', {})])
	assert.deepEqual(await absentJoined.acceptInviteWithStatus('CODE1'), { status: 'joined' })
	absentJoined.dispose()

	const malformedThenValid = withResult([node('group', { jid: '' }), node('group', { jid: '12345@g.us' })])
	assert.deepEqual(await malformedThenValid.acceptInviteWithStatus('CODE1'), { status: 'joined', jid: '12345@g.us' })
	malformedThenValid.dispose()

	const malformedThenPending = withResult([node('group', { jid: '' }), node('membership_approval_request', { jid: '12345@g.us' })])
	assert.deepEqual(await malformedThenPending.acceptInviteWithStatus('CODE1'), { status: 'pending', jid: '12345@g.us' })
	malformedThenPending.dispose()
})

test('HB-914 add. 8: a present-but-empty key_id rejects the key instead of surfacing keyId 0', async () => {
	const withKey = (keyAttrs) =>
		new GroupsService(
			new FakePort(() =>
				iqResult([groupNode('12345', 'S', [node('encryption_keys', {}, [node('group_encryption_key', keyAttrs, new Uint8Array([1, 2, 3]))])])])
			)
		)
	const emptyId = withKey({ key_id: '' })
	assert.equal((await emptyId.getGroupMetadata('12345@g.us')).encryptionKeys, undefined)
	emptyId.dispose()

	const emptyTime = withKey({ key_id: '7', key_update_time: '' })
	assert.equal((await emptyTime.getGroupMetadata('12345@g.us')).encryptionKeys, undefined)
	emptyTime.dispose()

	const absent = withKey({})
	const absentMeta = await absent.getGroupMetadata('12345@g.us')
	assert.equal(absentMeta.encryptionKeys.groupEncryptionKey.keyId, 0, 'an absent key_id keeps the recorded 0 default')
	assert.deepEqual([...absentMeta.encryptionKeys.groupEncryptionKey.key], [1, 2, 3])
	absent.dispose()

	const stated = withKey({ key_id: '7', key_update_time: '1700000000' })
	const statedMeta = await stated.getGroupMetadata('12345@g.us')
	assert.equal(statedMeta.encryptionKeys.groupEncryptionKey.keyId, 7)
	assert.equal(statedMeta.encryptionKeys.groupEncryptionKey.keyUpdateTime, 1700000000)
	stated.dispose()
})

// ---- 92: HB-1004 addendum 204 -------------------------------------------------

test('HB-1004 add. 204 B: an emit getter turning hostile after construction cannot fail a landed write', async () => {
	const events = []
	let emitReads = 0
	const bus = {
		on: () => () => {},
		get emit() {
			emitReads += 1
			if (emitReads > 1) {
				throw new Error('hostile emit getter')
			}

			return (event, payload) => events.push([event, payload])
		}
	}
	const groups = new GroupsService(new FakePort(() => iqResult([groupNode('555', 'Created')])), bus)
	const metadata = await groups.createGroup('Created', ['628111@s.whatsapp.net'])
	assert.equal(metadata.id, '555@g.us')
	assert.equal(events.length, 1)
	assert.equal(events[0][0], 'groups.upsert')
	groups.dispose()
})

test('HB-1004 add. 204 B: a throwing host emit loses the event only, never the call or the original error', async () => {
	const bus = {
		on: () => () => {},
		emit() {
			throw new Error('bus down')
		}
	}
	const groups = new GroupsService(new FakePort(() => iqResult([groupNode('555', 'Created')])), bus)
	assert.equal((await groups.createGroup('Created', ['628111@s.whatsapp.net'])).id, '555@g.us')
	groups.dispose()

	let calls = 0
	const failingPort = new FakePort(() => {
		calls += 1
		if (calls === 2) {
			throw Object.assign(new Error('second failed'), { code: 'iq/error' })
		}

		return iqResult([])
	})
	const settingGroups = new GroupsService(failingPort, bus)
	await assert.rejects(settingGroups.settingUpdate('111@g.us', { announce: true, restrict: true }), (error) => error?.message === 'second failed')
	settingGroups.dispose()

	const communities = new CommunitiesService(new FakePort(() => iqResult([])), bus)
	await communities.communityUpdateSubject('111@g.us', 'NewSubject')

	const failingCommunities = new CommunitiesService(
		new FakePort(() => {
			throw Object.assign(new Error('server said no'), { code: 'iq/error' })
		}),
		bus
	)
	await assert.rejects(failingCommunities.communityUpdateSubject('111@g.us', 'NewSubject'), (error) => error?.message === 'server said no')
})

test('HB-1004 add. 204 C: one hostile groups.update element cannot abort the merges behind it', async () => {
	const bus = new TypedBus()
	let queries = 0
	const port = new FakePort(() => {
		queries += 1
		return iqResult([groupNode('111', 'Original')])
	})
	const groups = new GroupsService(port, bus)
	await groups.getGroupMetadata('111@g.us')

	const updates = [{ id: '111@g.us', subject: 'A2' }]
	Object.defineProperty(updates, '1', {
		enumerable: true,
		get() {
			throw new Error('element boom')
		}
	})
	Object.defineProperty(updates, '2', { enumerable: true, value: { id: '111@g.us', subject: 'A3' } })
	updates.length = 3
	bus.emit('groups.update', { groups: updates })
	assert.equal((await groups.getGroupMetadata('111@g.us')).subject, 'A3', 'the update behind the hostile element still merged')
	assert.equal(queries, 1, 'served from the merged cache')

	bus.emit('group-participants.update', {
		get id() {
			throw new Error('id boom')
		}
	})
	assert.equal(bus.listenerErrorCount, 0, 'the hostile id read never reached the emitter')
	bus.emit('group-participants.update', { id: '111@g.us' })
	await groups.getGroupMetadata('111@g.us')
	assert.equal(queries, 2, 'a valid invalidation still drops the entry')
	groups.dispose()
	bus.dispose()
})

test('HB-1004 add. 204 D/E: shadowed or revoked key bytes never surface as key material', async () => {
	const withKeyContent = (content) =>
		new GroupsService(
			new FakePort(() => iqResult([groupNode('12345', 'S', [node('encryption_keys', {}, [node('group_encryption_key', { key_id: '7' }, content)])])]))
		)

	const shadowThrow = new Uint8Array([9, 8, 7])
	Object.defineProperty(shadowThrow, 'subarray', {
		value() {
			throw new Error('subarray shadow')
		}
	})
	const shadowThrowService = withKeyContent(shadowThrow)
	const shadowMeta = await shadowThrowService.getGroupMetadata('12345@g.us')
	assert.deepEqual([...shadowMeta.encryptionKeys.groupEncryptionKey.key], [9, 8, 7], 'the stored bytes are the validated bytes, never a 0-byte key')
	shadowThrowService.dispose()

	const shadowView = new Uint8Array([9, 8, 7])
	Object.defineProperty(shadowView, 'subarray', { value: () => new Uint8Array([1, 1, 1]) })
	const shadowViewService = withKeyContent(shadowView)
	const viewMeta = await shadowViewService.getGroupMetadata('12345@g.us')
	assert.deepEqual([...viewMeta.encryptionKeys.groupEncryptionKey.key], [9, 8, 7], 'a shadow view cannot substitute other bytes')
	shadowViewService.dispose()

	const revoked = Proxy.revocable(new Uint8Array([1, 2, 3]), {})
	revoked.revoke()
	const revokedService = withKeyContent(revoked.proxy)
	const revokedMeta = await revokedService.getGroupMetadata('12345@g.us')
	assert.equal(revokedMeta.encryptionKeys, undefined, 'a revoked view is not a key, and the parse resolves')
	revokedService.dispose()
})

test('HB-1004 add. 204 E: a revoked text payload reads as no text, not a raw throw', async () => {
	const revoked = Proxy.revocable(new Uint8Array([97]), {})
	revoked.revoke()
	const groups = new GroupsService(new FakePort(() => iqResult([groupNode('12345', 'S', [node('member_add_mode', {}, revoked.proxy)])])))
	const metadata = await groups.getGroupMetadata('12345@g.us')
	assert.equal(metadata.memberAddMode, undefined, 'the unreadable mode text states no mode')
	groups.dispose()

	const control = new GroupsService(
		new FakePort(() => iqResult([groupNode('12345', 'S', [node('member_add_mode', {}, new TextEncoder().encode('admin_add'))])]))
	)
	assert.equal((await control.getGroupMetadata('12345@g.us')).memberAddMode, 'admin')
	control.dispose()
})
