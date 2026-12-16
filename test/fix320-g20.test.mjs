// fix320-g20.test.mjs — batch 3.0.20 cluster G20 (run-2725, focus 4)
// regression tests: HB-676 add. 77, HB-849 add. 7, HB-795 add. 29,
// HB-1018 add. 79, HB-982 add. 73, HB-1007 add. 9, HB-954 add. 1,
// HB-1004 add. 151.
// Fully offline against fake ports and in-memory buses.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ChatsService } from '../dist/esm/services/chats.js'
import { CommunitiesService, parseCommunityNode } from '../dist/esm/services/communities.js'
import { ContactsService } from '../dist/esm/services/contacts.js'
import { GroupsService, parseGroupNode } from '../dist/esm/services/groups.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'
import { PresenceService } from '../dist/esm/services/presence.js'
import { PrivacyService } from '../dist/esm/services/privacy.js'

let unhandled = 0
process.on('unhandledRejection', () => {
	unhandled += 1
})
const tick = () => new Promise((resolve) => setTimeout(resolve, 15))

const iqResult = (content) => ({ tag: 'iq', attrs: { type: 'result' }, content })
const groupNode = (id, subject = 'S') => ({
	tag: 'group',
	attrs: { id, subject },
	content: [{ tag: 'participant', attrs: { jid: '628111@s.whatsapp.net' } }]
})
const communityNode = (id, subject = 'S') => ({
	tag: 'community',
	attrs: { id, subject },
	content: [{ tag: 'participant', attrs: { jid: '628111@s.whatsapp.net' } }, { tag: 'parent', attrs: {} }]
})

function makePort(handler) {
	const queries = []
	const nodeHandlers = new Map()
	const sent = []
	return {
		queries,
		sent,
		nodeHandlers,
		async query(node) {
			queries.push(node)
			return handler(node, queries)
		},
		onNode(tag, handlerFn) {
			nodeHandlers.set(tag, handlerFn)
			return () => {}
		},
		sendNode(node) {
			sent.push(node)
		},
		state() {
			return 'open'
		},
		creds() {
			return { me: { id: '628999@s.whatsapp.net', name: 'Me' } }
		},
		signal: {},
		identity: {}
	}
}

function makeBus() {
	const events = []
	return {
		events,
		emit(event, payload) {
			events.push([event, payload])
		},
		on() {
			return () => {}
		}
	}
}

const codeOf = (error) => (error && typeof error === 'object' && typeof error.code === 'string' ? error.code : 'NONE')

async function expectCode(fn, code) {
	try {
		await fn()
	} catch (error) {
		assert.equal(codeOf(error), code)
		return
	}

	assert.fail(`expected throw with code ${code}`)
}

// ---------- HB-676 addendum 77: multi-level thenable settle ----------

const rejecting = () => Promise.reject(new Error('orphan'))
const t2 = () => ({
	then(res) {
		if (typeof res === 'function') {
			res(1)
		}

		return rejecting()
	}
})
const t3 = () => ({
	then(res) {
		if (typeof res === 'function') {
			res(1)
		}

		return t2()
	}
})

test('HB-676 addendum 77: presence dispose settles a two-level thenable', async () => {
	const before = unhandled
	const port = makePort(() => iqResult([]))
	port.onNode = () => () => t2()
	const svc = new PresenceService(port, makeBus())
	svc.start()
	svc.dispose()
	await tick()
	assert.equal(unhandled - before, 0)
})

test('HB-676 addendum 77: groups dispose settles a three-level thenable', async () => {
	const before = unhandled
	const port = makePort(() => iqResult([]))
	const bus = { on: () => () => t3(), emit() {} }
	const svc = new GroupsService(port, bus)
	svc.dispose()
	await tick()
	assert.equal(unhandled - before, 0)
})

test('HB-676 addendum 77: notifications callback settles a three-level thenable', async () => {
	const before = unhandled
	const port = makePort(() => iqResult([]))
	const svc = new NotificationsService(port, makeBus(), { onAppStateDirty: () => t3() })
	svc.start()
	port.nodeHandlers.get('notification')({
		tag: 'notification',
		attrs: { from: '@s.whatsapp.net', id: 'n1', type: 'account_sync' },
		content: [{ tag: 'collection', attrs: { name: 'regular_low', type: 'dirty' } }]
	})
	await tick()
	assert.equal(unhandled - before, 0)
})

test('HB-676 addendum 77: notifications dispose settles a three-level thenable', async () => {
	const before = unhandled
	const port = makePort(() => iqResult([]))
	port.onNode = () => () => t3()
	const svc = new NotificationsService(port, makeBus(), {})
	svc.start()
	svc.dispose()
	await tick()
	assert.equal(unhandled - before, 0)
})

// ---------- HB-849 addendum 7: community id canonical userpart ----------

test('HB-849 addendum 7: parseCommunityNode refuses a leading-zero userpart', async () => {
	await expectCode(() => parseCommunityNode(communityNode('00123@g.us')), 'communities/invalid-response')
	await expectCode(() => parseGroupNode(groupNode('00123@g.us')), 'groups/invalid-response')
})

test('HB-849 addendum 7: communityMetadata refuses device and non-digit userparts', async () => {
	const port = makePort(() => iqResult([communityNode('123:5@g.us')]))
	const svc = new CommunitiesService(port, makeBus())
	await expectCode(() => svc.communityMetadata('123:5@g.us'), 'service/invalid-request')
	assert.equal(port.queries.length, 0)

	const port2 = makePort(() => iqResult([communityNode('abc@g.us')]))
	const svc2 = new CommunitiesService(port2, makeBus())
	await expectCode(() => svc2.communityMetadata('abc@g.us'), 'service/invalid-request')
	assert.equal(port2.queries.length, 0)
})

test('HB-849 addendum 7: a leading-zero community update cannot ghost past the groups cache', async () => {
	const bus = new TypedBus()
	const port = makePort((node) => {
		if (node.attrs.xmlns === 'w:g2' && node.attrs.type === 'get') {
			return iqResult([groupNode('123@g.us', 'Old')])
		}

		return iqResult([])
	})
	const gsvc = new GroupsService(port, bus)
	const csvc = new CommunitiesService(port, bus)
	await gsvc.getGroupMetadata('123@g.us')
	await expectCode(() => csvc.communityUpdateSubject('00123@g.us', 'New'), 'service/invalid-request')
	await csvc.communityUpdateSubject('123@g.us', 'New2')
	const after = await gsvc.getGroupMetadata('123@g.us')
	assert.equal(after.subject, 'New2')
})

// ---------- HB-795 addendum 29: canonical dedupe/matching ----------

function outcomePort(answerJids) {
	return makePort((node) => {
		const action = node.content?.[0]?.tag
		return iqResult([
			{
				tag: action,
				attrs: {},
				content: answerJids.map((jid) => ({ tag: 'participant', attrs: { jid } }))
			}
		])
	})
}

test('HB-795 addendum 29: participantsUpdate dedupes two spellings of one participant', async () => {
	const port = outcomePort(['628111@s.whatsapp.net'])
	const bus = makeBus()
	const svc = new GroupsService(port, bus)
	const outcomes = await svc.participantsUpdate('123@g.us', ['628111@s.whatsapp.net', '628111:5@s.whatsapp.net'], 'add')
	assert.equal(port.queries[0].content[0].content.length, 1)
	assert.equal(outcomes.length, 1)
	assert.equal(bus.events.length, 1)
})

test('HB-795 addendum 29: a leading-zero request matches its canonical answer', async () => {
	const port = outcomePort(['628111@s.whatsapp.net'])
	const bus = makeBus()
	const svc = new GroupsService(port, bus)
	const outcomes = await svc.participantsUpdate('123@g.us', ['00628111@s.whatsapp.net'], 'add')
	assert.equal(outcomes.length, 1)
	assert.equal(outcomes[0].jid, '628111@s.whatsapp.net')
	assert.equal(bus.events.length, 1)
})

test('HB-795 addendum 29: createGroup dedupes two spellings of one participant', async () => {
	const port = makePort(() => iqResult([groupNode('123@g.us')]))
	const svc = new GroupsService(port, makeBus())
	await svc.createGroup('S', ['628111@s.whatsapp.net', '628111:5@s.whatsapp.net'])
	const wire = port.queries[0].content[0].content.filter((node) => node.tag === 'participant')
	assert.equal(wire.length, 1)
	assert.equal(wire[0].attrs.jid, '628111@s.whatsapp.net')
})

test('HB-795 addendum 29: community participants dedupe and match canonically', async () => {
	const port = makePort(() =>
		iqResult([
			{
				tag: 'add',
				attrs: {},
				content: [{ tag: 'participant', attrs: { jid: '628111@s.whatsapp.net' } }]
			}
		])
	)
	const svc = new CommunitiesService(port, makeBus())
	const outcomes = await svc.communityParticipantsUpdate('123@g.us', ['00628111@s.whatsapp.net'], 'add')
	assert.equal(outcomes.length, 1)
	const outcomes2 = await svc.communityParticipantsUpdate('123@g.us', ['628111@s.whatsapp.net', '628111:5@s.whatsapp.net'], 'add')
	assert.equal(port.queries[1].content[0].content.length, 1)
	assert.equal(outcomes2.length, 1)
})

test('HB-795 addendum 29: approval records dedupe two spellings of one requester', async () => {
	const port = makePort(() =>
		iqResult([
			{
				tag: 'membership_approval_requests',
				attrs: {},
				content: [
					{ tag: 'membership_approval_request', attrs: { jid: '628111@s.whatsapp.net' } },
					{ tag: 'membership_approval_request', attrs: { jid: '628111:5@s.whatsapp.net' } }
				]
			}
		])
	)
	const svc = new CommunitiesService(port, makeBus())
	const records = await svc.communityRequestParticipantsList('123@g.us')
	assert.equal(records.length, 1)
	assert.equal(records[0].jid, '628111@s.whatsapp.net')
})

test('HB-795 addendum 29: favorites dedupe two spellings of one chat', async () => {
	const patches = []
	const patcher = {
		async applyPatch(spec) {
			patches.push(spec)
		}
	}
	const svc = new ChatsService(makePort(() => iqResult([])), makeBus(), patcher)
	await svc.addToFavorites(['628111@s.whatsapp.net', '628111:5@s.whatsapp.net'])
	const bytes = Buffer.from(patches[0].actionInner).toString('latin1')
	assert.equal(bytes.includes('628111:5@s.whatsapp.net'), false)
	assert.equal(bytes.includes('628111@s.whatsapp.net'), true)
})

test('HB-795 addendum 29: device spellings 5 and 05 are one device', async () => {
	let got
	const port = makePort(() => iqResult([]))
	const svc = new NotificationsService(port, makeBus(), {
		onDevicesUpdate: (update) => {
			got = update
		}
	})
	svc.start()
	port.nodeHandlers.get('notification')({
		tag: 'notification',
		attrs: { from: '628111@s.whatsapp.net', id: 'd1', type: 'devices' },
		content: [
			{
				tag: 'add',
				attrs: {},
				content: [
					{ tag: 'device', attrs: { jid: '628111:5@s.whatsapp.net' } },
					{ tag: 'device', attrs: { jid: '628111:05@s.whatsapp.net' } }
				]
			}
		]
	})
	await tick()
	assert.deepEqual(got.devices, ['628111:5@s.whatsapp.net'])
})

test('HB-795 addendum 29: blocklist deltas dedupe two spellings of one user', async () => {
	const bus = makeBus()
	const port = makePort(() => iqResult([]))
	const svc = new NotificationsService(port, bus, {})
	svc.start()
	port.nodeHandlers.get('notification')({
		tag: 'notification',
		attrs: { from: '@s.whatsapp.net', id: 'x4', type: 'account_sync' },
		content: [
			{
				tag: 'blocklist',
				attrs: {},
				content: [
					{ tag: 'item', attrs: { jid: '628111@s.whatsapp.net', action: 'block' } },
					{ tag: 'item', attrs: { jid: '628111:5@s.whatsapp.net', action: 'block' } }
				]
			}
		]
	})
	await tick()
	assert.equal(bus.events.length, 1)
	assert.deepEqual(bus.events[0][1].blocklist, ['628111@s.whatsapp.net'])
})

test('HB-795 addendum 29: presence emits canonical ids', async () => {
	const bus = makeBus()
	const port = makePort(() => iqResult([]))
	const svc = new PresenceService(port, bus)
	svc.start()
	port.nodeHandlers.get('presence')({ tag: 'presence', attrs: { from: '628111:5@s.whatsapp.net', type: 'available' } })
	port.nodeHandlers.get('presence')({ tag: 'presence', attrs: { from: '00628222@s.whatsapp.net', type: 'available' } })
	port.nodeHandlers.get('chatstate')({
		tag: 'chatstate',
		attrs: { from: '123@g.us', participant: '628111:5@s.whatsapp.net' },
		content: [{ tag: 'composing', attrs: {} }]
	})
	// Batch 3.0.25 amendment (HB-752 add. 4): the group
	// chatstate emits the group as id; the canonical
	// participant id lives in the presences map.
	assert.deepEqual(
		bus.events.map((event) => event[1].id),
		['628111@s.whatsapp.net', '628222@s.whatsapp.net', '123@g.us']
	)
	assert.deepEqual(Object.keys(bus.events[2][1].presences), ['628111@s.whatsapp.net'], 'the participant id is canonicalised in presences')
})

// ---------- HB-1018 addendum 79: lone-surrogate residue ----------

test('HB-1018 addendum 79: communityUpdateDescription refuses a lone surrogate', async () => {
	const port = makePort((node) => {
		if (node.attrs.type === 'get') {
			return iqResult([communityNode('123@g.us')])
		}

		return iqResult([])
	})
	const svc = new CommunitiesService(port, makeBus())
	await expectCode(() => svc.communityUpdateDescription('123@g.us', 'bad\ud800'), 'service/invalid-request')
	assert.equal(
		port.queries.some((query) => query.attrs.type === 'set'),
		false
	)
})

test('HB-1018 addendum 79: setPrivacy refuses lone-surrogate and control values', async () => {
	const port = makePort(() => iqResult([]))
	const svc = new PrivacyService(port, makeBus())
	await expectCode(() => svc.setPrivacy('last', 'a\ud800b'), 'service/invalid-request')
	await expectCode(() => svc.setPrivacy('last', 'a\u0001b'), 'service/invalid-request')
	await expectCode(() => svc.setPrivacy('last', ' '), 'service/invalid-request')
	assert.equal(port.queries.length, 0)
	await svc.setPrivacy('last', 'all')
	assert.equal(port.queries.length, 1)
})

test('HB-1018 addendum 79: a lone-surrogate approval attr is omitted from the record', async () => {
	const port = makePort(() =>
		iqResult([
			{
				tag: 'membership_approval_requests',
				attrs: {},
				content: [{ tag: 'membership_approval_request', attrs: { jid: '628111@s.whatsapp.net', note: 'x\ud800' } }]
			}
		])
	)
	const svc = new CommunitiesService(port, makeBus())
	const records = await svc.communityRequestParticipantsList('123@g.us')
	assert.equal(records.length, 1)
	assert.equal(records[0].note, undefined)
	assert.equal(records[0].jid, '628111@s.whatsapp.net')
})

// ---------- HB-982 addendum 73: cap residue ----------

test('HB-982 addendum 73: communityCreate caps the body like the subject', async () => {
	const port = makePort(() => iqResult([groupNode('123@g.us')]))
	const svc = new CommunitiesService(port, makeBus())
	await expectCode(() => svc.communityCreate('S', 'x'.repeat(100000)), 'service/invalid-request')
	assert.equal(port.queries.length, 0)
	await expectCode(() => svc.communityCreate('x'.repeat(5000), 'ok'), 'service/invalid-request')
})

test('HB-982 addendum 73: contact names are length-capped', async () => {
	const patches = []
	const patcher = {
		async applyPatch(spec) {
			patches.push(spec)
		}
	}
	const svc = new ContactsService(makePort(() => iqResult([])), makeBus(), patcher)
	await expectCode(() => svc.addOrEditContact('628111@s.whatsapp.net', { fullName: 'n'.repeat(100000) }), 'service/invalid-request')
	await expectCode(
		() => svc.addOrEditContact('628111@s.whatsapp.net', { fullName: 'Ok', firstName: 'n'.repeat(100000) }),
		'service/invalid-request'
	)
	assert.equal(patches.length, 0)
})

test('HB-982 addendum 73: setPrivacy values are length-capped', async () => {
	const port = makePort(() => iqResult([]))
	const svc = new PrivacyService(port, makeBus())
	await expectCode(() => svc.setPrivacy('last', 'v'.repeat(5000)), 'service/invalid-request')
	assert.equal(port.queries.length, 0)
})

test('HB-982 addendum 73: account-sync junk children do not shadow a dirty tail', async () => {
	const dirty = []
	const port = makePort(() => iqResult([]))
	const svc = new NotificationsService(port, makeBus(), { onAppStateDirty: (name) => dirty.push(name) })
	svc.start()
	const junk = Array.from({ length: 1024 }, () => ({ tag: 'junk', attrs: {} }))
	port.nodeHandlers.get('notification')({
		tag: 'notification',
		attrs: { from: '@s.whatsapp.net', id: 'e3', type: 'account_sync' },
		content: [...junk, { tag: 'collection', attrs: { name: 'regular_low', type: 'dirty' } }]
	})
	await tick()
	assert.deepEqual(dirty, ['regular_low'])
})

test('HB-982 addendum 73: group-notification junk children do not shadow a subject tail', async () => {
	const bus = makeBus()
	const port = makePort(() => iqResult([]))
	const svc = new NotificationsService(port, bus, {})
	svc.start()
	const junk = Array.from({ length: 1024 }, () => ({ tag: 'junk', attrs: {} }))
	port.nodeHandlers.get('notification')({
		tag: 'notification',
		attrs: { from: '123@g.us', id: 'e4', type: 'w:gp2' },
		content: [...junk, { tag: 'subject', attrs: { subject: 'Tail' } }]
	})
	await tick()
	assert.equal(bus.events.length, 1)
	assert.equal(bus.events[0][1].groups[0].subject, 'Tail')
})

test('HB-982 addendum 73: newsletter junk children do not shadow a view tail', async () => {
	const bus = makeBus()
	const port = makePort(() => iqResult([]))
	const svc = new NotificationsService(port, bus, {})
	svc.start()
	const junk = Array.from({ length: 1024 }, () => ({ tag: 'junk', attrs: {} }))
	port.nodeHandlers.get('notification')({
		tag: 'notification',
		attrs: { from: '123@newsletter', id: 'x5', type: 'newsletter' },
		content: [...junk, { tag: 'view', attrs: {}, content: '7' }]
	})
	await tick()
	assert.equal(bus.events.length, 1)
	assert.equal(bus.events[0][1].count, 7)
})

test('HB-982 addendum 73: onWhatsApp caps the total number count', async () => {
	const port = makePort(() => iqResult([{ tag: 'usync', attrs: {}, content: [{ tag: 'list', attrs: {}, content: [] }] }]))
	const svc = new ContactsService(port, makeBus())
	const nums = Array.from({ length: 5000 }, (_, i) => `628${100000 + i}`)
	await expectCode(() => svc.onWhatsApp(nums), 'service/invalid-request')
	assert.equal(port.queries.length, 0)
})

test('HB-982 addendum 73: onWhatsApp examined budget stops a lying-length iterator', async () => {
	const proxyNums = new Proxy(['628111'], {
		get(target, prop, receiver) {
			if (prop === 'length') {
				return 1
			}

			if (prop === Symbol.iterator) {
				return function* () {
					for (let i = 0; i < 5000; i++) {
						yield `628${100000 + i}`
					}
				}
			}

			return Reflect.get(target, prop, receiver)
		}
	})
	const port = makePort(() => iqResult([{ tag: 'usync', attrs: {}, content: [{ tag: 'list', attrs: {}, content: [] }] }]))
	const svc = new ContactsService(port, makeBus())
	await expectCode(() => svc.onWhatsApp(proxyNums), 'service/invalid-request')
	assert.equal(port.queries.length, 0)
})

// ---------- HB-1007 addendum 9: USync binding canonical ----------

function statusPort(users) {
	return makePort(() =>
		iqResult([
			{
				tag: 'usync',
				attrs: {},
				content: [{ tag: 'list', attrs: {}, content: users }]
			}
		])
	)
}
const statusUser = (jid, text = 'hi') => ({
	tag: 'user',
	attrs: { jid },
	content: [{ tag: 'status', attrs: { t: '1700000000' }, content: text }]
})

test('HB-1007 addendum 9: fetchStatus accepts bare and device spellings of the requested user', async () => {
	const bare = await new ContactsService(statusPort([statusUser('628111@s.whatsapp.net')]), makeBus()).fetchStatus('628111')
	assert.equal(bare.status, 'hi')
	assert.equal(bare.jid, '628111@s.whatsapp.net')
	const device = await new ContactsService(statusPort([statusUser('628111@s.whatsapp.net')]), makeBus()).fetchStatus(
		'628111:5@s.whatsapp.net'
	)
	assert.equal(device.status, 'hi')
})

test('HB-1007 addendum 9: fetchStatus picks the requested user behind a stranger', async () => {
	const svc = new ContactsService(
		statusPort([statusUser('628999@s.whatsapp.net', 'stranger'), statusUser('628111@s.whatsapp.net', 'mine')]),
		makeBus()
	)
	const result = await svc.fetchStatus('628111@s.whatsapp.net')
	assert.equal(result.status, 'mine')
})

test('HB-1007 addendum 9: fetchStatus still refuses a strangers-only answer', async () => {
	const svc = new ContactsService(statusPort([statusUser('628999@s.whatsapp.net', 'stranger')]), makeBus())
	await expectCode(() => svc.fetchStatus('628111@s.whatsapp.net'), 'service/invalid-response')
})

test('HB-1007 addendum 9: fetchBusinessInfo accepts a bare requested id', async () => {
	const port = makePort(() =>
		iqResult([
			{
				tag: 'usync',
				attrs: {},
				content: [
					{
						tag: 'list',
						attrs: {},
						content: [
							{
								tag: 'user',
								attrs: { jid: '628111@s.whatsapp.net' },
								content: [{ tag: 'business', attrs: {}, content: [{ tag: 'verified_name', attrs: {}, content: 'Shop' }] }]
							}
						]
					}
				]
			}
		])
	)
	const svc = new ContactsService(port, makeBus())
	const info = await svc.fetchBusinessInfo('628111')
	assert.equal(info.verifiedName, 'Shop')
})

test('HB-1007 addendum 9: fetchBlocklist keeps only user addresses', async () => {
	const port = makePort(() =>
		iqResult([
			{
				tag: 'list',
				attrs: {},
				content: [
					{ tag: 'item', attrs: { jid: '123@g.us' } },
					{ tag: 'item', attrs: { jid: '123@newsletter' } },
					{ tag: 'item', attrs: { jid: '628111@s.whatsapp.net' } }
				]
			}
		])
	)
	const svc = new ContactsService(port, makeBus())
	assert.deepEqual(await svc.fetchBlocklist(), ['628111@s.whatsapp.net'])
})

test('HB-1007 addendum 9: updateBlockStatus refuses a group jid before any query', async () => {
	const port = makePort(() => iqResult([]))
	const svc = new ContactsService(port, makeBus())
	await expectCode(() => svc.updateBlockStatus('123@g.us', 'block'), 'service/invalid-request')
	assert.equal(port.queries.length, 0)
	await svc.updateBlockStatus('628111:5@s.whatsapp.net', 'block')
	assert.equal(port.queries[0].content[0].attrs.jid, '628111@s.whatsapp.net')
})

// ---------- HB-954 addendum 1: profile picture type guard ----------

test('HB-954 addendum 1: profilePictureUrl refuses an unrecorded type', async () => {
	// HB-878 addendum 23: the fixture url rides a media host so
	// it passes the locator predicate.
	const port = makePort(() => iqResult([{ tag: 'picture', attrs: { url: 'https://mmg.whatsapp.net/y' } }]))
	const svc = new ContactsService(port, makeBus())
	await expectCode(() => svc.profilePictureUrl('628111@s.whatsapp.net', 'bogus'), 'service/invalid-request')
	assert.equal(port.queries.length, 0)
	const url = await svc.profilePictureUrl('628111@s.whatsapp.net', 'preview')
	assert.equal(url, 'https://mmg.whatsapp.net/y')
	assert.equal(port.queries[0].content[0].attrs.type, 'preview')
})

// ---------- HB-1004 addendum 151: Proxy/getter residue ----------

test('HB-1004 addendum 151: a Proxy mediaKey takes a structured refusal', async () => {
	const svc = new ChatsService(makePort(() => iqResult([])), makeBus())
	const proxyKey = new Proxy(new Uint8Array(32), {})
	// The refusal is structured (the shared builder's own code),
	// never the raw TypeError (code NONE) the Proxy used to throw.
	try {
		svc.buildDirectChatThemeContent({ wallpaper: { kind: 'customImage', directPath: '/x', mediaKey: proxyKey } })
		assert.fail('expected a structured refusal')
	} catch (error) {
		assert.notEqual(codeOf(error), 'NONE')
	}
	const ok = svc.buildDirectChatThemeContent({
		wallpaper: { kind: 'customImage', directPath: '/x', mediaKey: new Uint8Array(32) }
	})
	assert.equal(typeof ok, 'object')
})

test('HB-1004 addendum 151: a throwing onWhatsApp element getter takes a structured refusal', async () => {
	const svc = new ContactsService(makePort(() => iqResult([])), makeBus())
	const evil = ['628111']
	Object.defineProperty(evil, '1', {
		get() {
			throw new Error('getter boom')
		}
	})
	evil.length = 2
	await expectCode(() => svc.onWhatsApp(evil), 'service/invalid-request')
	await expectCode(() => svc.onWhatsApp([42]), 'service/invalid-request')
})

test('HB-1004 addendum 151: fetchPrivacySettings keeps __proto__ visible and first duplicates win', async () => {
	const port = makePort(() =>
		iqResult([
			{
				tag: 'privacy',
				attrs: {},
				content: [
					{ tag: 'category', attrs: { name: '__proto__', value: 'all' } },
					{ tag: 'category', attrs: { name: 'last', value: 'none' } },
					{ tag: 'category', attrs: { name: 'last', value: 'all' } }
				]
			}
		])
	)
	const svc = new PrivacyService(port, makeBus())
	const settings = await svc.fetchPrivacySettings()
	assert.equal(Object.prototype.hasOwnProperty.call(settings, '__proto__'), true)
	assert.equal(settings['__proto__'], 'all')
	assert.equal(settings.last, 'none')
	assert.deepEqual(Object.keys(settings).sort(), ['__proto__', 'last'])
})
