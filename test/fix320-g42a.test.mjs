// fix320-g42a.test.mjs — batch 3.0.20 group G42a (run-2746,
// focus 4 groups/chats/notifications) regressions:
//
//   HB-1047 (item 596): a group star could not name its
//   participant — the star index participant slot was always
//   '0', so the patch named a message key that does not exist.
//   HB-849 addendum 11 (item 597): outbound group/community
//   participants carried no domain binding — newsletter, group
//   and nonsense addresses departed as participants.
//   HB-609 addendum 61 (item 598): first-child container
//   shadowing left over from addendum 58 — an empty or broken
//   first container hid the valid answer behind it at six
//   sites.
//   HB-795 addendum 33 (item 599): fetchAllParticipating
//   returned the stale record its own seq guard had already
//   kept out of the cache and the emit.
//   HB-795 addendum 34 (item 600): group receipts emitted
//   participant/chatId in non-canonical spelling, so receipt
//   dedupe missed the same member twice spelled.
//   HB-657 addendum 8 (item 601): devices notifications bound
//   a device only by userpart — a newsletter/group device
//   rode into the sender's device list.
//
// Trials mirror the run-2746 hunt probe facets and fail
// without their fix; controls pin the behaviour that must
// not change. Fully offline against fake ports.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider } from '../dist/esm/signal/index.js'
import { ChatsService } from '../dist/esm/services/chats.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'
import { GroupsService } from '../dist/esm/services/groups.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms))

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const iq = (content) => node('iq', { type: 'result' }, content)

const groupNode = (id, subject = 'Subjek', extra = []) =>
	node('group', { id, subject, creator: '628111@s.whatsapp.net', creation: '1700000000' }, [
		node('participant', { jid: '628111@s.whatsapp.net', type: 'superadmin' }),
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
		return { me: { id: '628999@s.whatsapp.net' } }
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

	inject(injected) {
		for (const handler of [...(this.handlers.get(injected.tag) ?? [])]) {
			handler(injected)
		}
	}

	sendNode() {}

	async query() {
		throw new Error('unused')
	}

	creds() {
		return { me: { id: '628999@s.whatsapp.net' } }
	}
}

const notif = (attrs, content) => node('notification', attrs, content)
const childTag = (queried) => queried?.content?.[0]?.tag
const participantsOf = (queried) => (queried?.content?.[0]?.content ?? []).map((child) => child.attrs?.jid)

test('HB-1047: a group star names its participant; a group star without one refuses', async () => {
	const specs = []
	const chats = new ChatsService(new FakeQueryPort(() => iq([])), new TypedBus(), {
		applyPatch: async (spec) => {
			specs.push(spec)
		}
	})
	await chats.starMessage('111@g.us', 'M1', true, false, '628111@s.whatsapp.net')
	assert.deepEqual(specs[0].index, ['star', '111@g.us', 'M1', '0', '628111@s.whatsapp.net'])
	// A device-suffixed, leading-zero participant spelling
	// canonicalises into the slot.
	await chats.starMessage('111@g.us', 'M2', true, false, '00628222:5@s.whatsapp.net')
	assert.deepEqual(specs[1].index, ['star', '111@g.us', 'M2', '0', '628222@s.whatsapp.net'])
	// No participant: the patch would name a key that does
	// not exist, so the call refuses before any patch.
	await assert.rejects(() => chats.starMessage('111@g.us', 'M3', true), hasCode('service/invalid-request'))
	await assert.rejects(
		() => chats.chatModify('111@g.us', { star: { messageId: 'M3', starred: true } }),
		hasCode('service/invalid-request')
	)
	// A non-user participant names no sender.
	await assert.rejects(
		() => chats.starMessage('111@g.us', 'M3', true, false, '123@newsletter'),
		hasCode('service/invalid-request')
	)
	assert.equal(specs.length, 2)
	// Control: a direct-chat star keeps the '0' slot, and a
	// participant there refuses instead of naming a ghost key.
	await chats.starMessage('628111@s.whatsapp.net', 'M1', true)
	assert.deepEqual(specs[2].index, ['star', '628111@s.whatsapp.net', 'M1', '0', '0'])
	await assert.rejects(
		() => chats.starMessage('628111@s.whatsapp.net', 'M1', true, false, '628111@s.whatsapp.net'),
		hasCode('service/invalid-request')
	)
	assert.equal(specs.length, 3)
})

test('HB-849 addendum 11: outbound participants are bound to canonical user addresses', async () => {
	const port = new FakeQueryPort((queried) => {
		if (childTag(queried) === 'create') {
			return iq([groupNode('111@g.us', 'Grup')])
		}

		if (childTag(queried) === 'add') {
			const batch = queried.content[0].content.map((child) => node('participant', { jid: child.attrs.jid }))
			return iq([node('add', {}, batch)])
		}

		return iq([])
	})
	const groups = new GroupsService(port, new TypedBus())
	for (const ghost of ['123@newsletter', '123@g.us', 'abc@s.whatsapp.net', 'xyz', '628111@broadcast']) {
		await assert.rejects(() => groups.createGroup('Grup', [ghost]), hasCode('service/invalid-request'))
		await assert.rejects(
			() => groups.participantsUpdate('111@g.us', [ghost], 'add'),
			hasCode('service/invalid-request')
		)
	}

	assert.equal(port.queries.length, 0)
	// Control: bare digits key as the phone-number address;
	// device and leading-zero spellings canonicalise; a LID
	// participant departs on its own domain.
	const outcomes = await groups.participantsUpdate(
		'111@g.us',
		['628222', '00628333:5@s.whatsapp.net', '6212345@lid'],
		'add'
	)
	assert.deepEqual(participantsOf(port.queries[0]), [
		'628222@s.whatsapp.net',
		'628333@s.whatsapp.net',
		'6212345@lid'
	])
	assert.deepEqual(
		outcomes.map((outcome) => `${outcome.jid}:${outcome.status}`),
		['628222@s.whatsapp.net:200', '628333@s.whatsapp.net:200', '6212345@lid:200']
	)
	const created = await groups.createGroup('Grup', ['628222'])
	assert.equal(created.id, '111@g.us')
	assert.deepEqual(participantsOf(port.queries[1]), ['628222@s.whatsapp.net'])
	groups.dispose()

	const commPort = new FakeQueryPort((queried) => {
		const batch = (queried.content?.[0]?.content ?? []).map((child) => node('participant', { jid: child.attrs.jid }))
		return iq([node('add', {}, batch)])
	})
	const communities = new CommunitiesService(commPort, new TypedBus())
	await assert.rejects(
		() => communities.communityParticipantsUpdate('222@g.us', ['123@newsletter', 'abc@s.whatsapp.net'], 'add'),
		hasCode('service/invalid-request')
	)
	assert.equal(commPort.queries.length, 0)
	const commOutcomes = await communities.communityParticipantsUpdate('222@g.us', ['628222'], 'add')
	assert.deepEqual(participantsOf(commPort.queries[0]), ['628222@s.whatsapp.net'])
	assert.equal(commOutcomes.length, 1)
})

test('HB-609 addendum 61: a broken first container does not shadow the valid answer behind it', async () => {
	const mkPort = (result) => new FakeQueryPort(() => result)
	// Participants update: an empty <add> first.
	const bus1 = new TypedBus()
	const events1 = []
	bus1.on('group-participants.update', (event) => events1.push(event))
	const g1 = new GroupsService(
		mkPort(
			iq([
				node('add', {}, []),
				node('add', {}, [node('participant', { jid: '628111@s.whatsapp.net' })])
			])
		),
		bus1
	)
	const outcomes = await g1.participantsUpdate('111@g.us', ['628111@s.whatsapp.net'], 'add')
	assert.equal(outcomes.length, 1)
	assert.equal(outcomes[0].status, '200')
	assert.equal(events1.length, 1)
	// Control: a single empty <add> still emits no event (the
	// batch changed nobody); HB-852 add. 3 gives the unanswered
	// participant an explicit 'missing' outcome.
	const bus1c = new TypedBus()
	const events1c = []
	bus1c.on('group-participants.update', (event) => events1c.push(event))
	const g1c = new GroupsService(mkPort(iq([node('add', {}, [])])), bus1c)
	assert.deepEqual(await g1c.participantsUpdate('111@g.us', ['628111@s.whatsapp.net'], 'add'), [
		{ jid: '628111@s.whatsapp.net', status: 'missing' }
	])
	assert.equal(events1c.length, 0)

	// Bulk participating: an empty <groups> first.
	const g2 = new GroupsService(
		mkPort(iq([node('groups', {}, []), node('groups', {}, [groupNode('555@g.us')])])),
		new TypedBus()
	)
	assert.deepEqual(Object.keys(await g2.fetchAllParticipating()), ['555@g.us'])
	const g2c = new GroupsService(mkPort(iq([node('groups', {}, [])])), new TypedBus())
	assert.deepEqual(await g2c.fetchAllParticipating(), {})

	// Accept invite: a <group> without a jid first.
	const g3 = new GroupsService(
		mkPort(iq([node('group', {}), node('group', { jid: '777@g.us' })])),
		new TypedBus()
	)
	assert.equal(await g3.acceptInvite('KODE123'), '777@g.us')
	assert.deepEqual(await g3.acceptInviteWithStatus('KODE123'), { status: 'joined', jid: '777@g.us' })
	// Control: a lone jid-less <group> keeps the joined
	// verdict of acceptInviteWithStatus.
	const g3c = new GroupsService(mkPort(iq([node('group', {})])), new TypedBus())
	assert.deepEqual(await g3c.acceptInviteWithStatus('KODE123'), { status: 'joined' })

	// Community bulk: an empty <communities> first.
	const c5 = new CommunitiesService(
		mkPort(
			iq([
				node('communities', {}, []),
				node('communities', {}, [
					node('community', { id: '888@g.us', subject: 'Kom' }, [
						node('participant', { jid: '628111@s.whatsapp.net' })
					])
				])
			])
		),
		new TypedBus()
	)
	assert.deepEqual(Object.keys(await c5.communityFetchAllParticipating()), ['888@g.us'])

	// Devices notification: an <error> child first.
	const calls = []
	const dport = new FakeNotifPort()
	const dsvc = new NotificationsService(dport, new TypedBus(), { onDevicesUpdate: (update) => calls.push(update) })
	dsvc.start()
	dport.inject(
		notif({ from: '628111@s.whatsapp.net', id: 'N1', type: 'devices' }, [
			node('error', {}, [node('device', { jid: '628111:9@s.whatsapp.net' })]),
			node('add', {}, [node('device', { jid: '628111:5@s.whatsapp.net' })])
		])
	)
	assert.equal(calls.length, 1)
	assert.deepEqual(calls[0].devices, ['628111:5@s.whatsapp.net'])
	assert.equal(calls[0].action, 'add')
	dsvc.dispose()

	// Create notification: a broken <group> first.
	const bus6 = new TypedBus()
	const upserts = []
	bus6.on('groups.upsert', (event) => upserts.push(event))
	const port6 = new FakeNotifPort()
	const svc6 = new NotificationsService(port6, bus6)
	svc6.start()
	port6.inject(
		notif({ from: '111@g.us', id: 'N4', type: 'w:gp2', participant: '628111@s.whatsapp.net' }, [
			node('create', {}, [node('group', { subject: 'Rusak' }, []), groupNode('111@g.us', 'Sah')])
		])
	)
	assert.equal(upserts.length, 1)
	assert.equal(upserts[0].groups[0].subject, 'Sah')
	svc6.dispose()
	for (const service of [g1, g1c, g2, g2c, g3, g3c]) {
		service.dispose()
	}
})

test('HB-795 addendum 33: fetchAllParticipating never returns the record its seq guard proved stale', async () => {
	let releaseBulk
	const bulkGate = new Promise((resolve) => {
		releaseBulk = resolve
	})
	const port = new FakeQueryPort(async (queried) => {
		if (childTag(queried) === 'participating') {
			await bulkGate
			return iq([node('groups', {}, [groupNode('111@g.us', 'Lama')])])
		}

		return iq([groupNode('111@g.us', 'Lama')])
	})
	const bus = new TypedBus()
	const groups = new GroupsService(port, bus)
	const seeded = await groups.getGroupMetadata('111@g.us')
	assert.equal(seeded.subject, 'Lama')
	const bulkPromise = groups.fetchAllParticipating()
	bus.emit('groups.update', { groups: [{ id: '111@g.us', subject: 'Baru' }] })
	assert.equal((await groups.getGroupMetadata('111@g.us')).subject, 'Baru')
	releaseBulk()
	const bulk = await bulkPromise
	assert.equal(bulk['111@g.us']?.subject, 'Baru')
	assert.equal((await groups.getGroupMetadata('111@g.us')).subject, 'Baru')
	groups.dispose()
	// Control: without the interleave the bulk record is
	// the answer everywhere.
	const portC = new FakeQueryPort((queried) =>
		childTag(queried) === 'participating'
			? iq([node('groups', {}, [groupNode('111@g.us', 'Lama')])])
			: iq([groupNode('111@g.us', 'Lama')])
	)
	const groupsC = new GroupsService(portC, new TypedBus())
	const bulkC = await groupsC.fetchAllParticipating()
	assert.equal(bulkC['111@g.us']?.subject, 'Lama')
	assert.equal((await groupsC.getGroupMetadata('111@g.us')).subject, 'Lama')
	groupsC.dispose()
})

test('HB-795 addendum 34: group receipts emit canonical chatId/participant and dedupe across spellings', async () => {
	class FakeMsgPort {
		constructor(signal) {
			this.signal = signal
			this.identity = new IdentityMap()
			this.sent = []
			this.handlers = new Map()
		}

		sendNode(sent) {
			this.sent.push(sent)
		}

		async query() {
			throw new Error('unused')
		}

		onNode(tag, handler) {
			if (!this.handlers.has(tag)) {
				this.handlers.set(tag, new Set())
			}

			this.handlers.get(tag).add(handler)
			return () => this.handlers.get(tag).delete(handler)
		}

		state() {
			return 'registered'
		}

		creds() {
			return { me: { id: '628999@s.whatsapp.net' } }
		}

		inject(injected) {
			for (const handler of [...(this.handlers.get(injected.tag) ?? [])]) {
				handler(injected)
			}
		}
	}

	const port = new FakeMsgPort(new EngineSignalProvider())
	const bus = new TypedBus()
	const receipts = []
	bus.on('message-receipt.update', (event) => receipts.push(event))
	const svc = new MessagesService(port, bus, { store: new MemoryMessageStore(), sleep: async () => {} })
	svc.start()
	port.inject({
		tag: 'receipt',
		attrs: { from: '00123@g.us', id: 'M1', type: 'read' },
		content: [
			node('participants', {}, [
				node('participant', { key: '00628111:5@s.whatsapp.net', message_id: 'M1' }),
				node('participant', { key: '628111@s.whatsapp.net', message_id: 'M1' })
			])
		]
	})
	await tick(30)
	const flat = receipts.flatMap((event) => event.receipts)
	assert.equal(flat.length, 1)
	assert.equal(flat[0].chatId, '123@g.us')
	assert.equal(flat[0].participant, '628111@s.whatsapp.net')
	// The stanza-level receipt canonicalises the same way.
	receipts.length = 0
	port.inject({
		tag: 'receipt',
		attrs: { from: '00123@g.us', id: 'M2', type: 'read', participant: '00628222:3@s.whatsapp.net' },
		content: []
	})
	await tick(30)
	const flat2 = receipts.flatMap((event) => event.receipts)
	assert.equal(flat2.length, 1)
	assert.equal(flat2[0].chatId, '123@g.us')
	assert.equal(flat2[0].participant, '628222@s.whatsapp.net')
	// Control: canonical duplicates still dedupe to one.
	receipts.length = 0
	port.inject({
		tag: 'receipt',
		attrs: { from: '123@g.us', id: 'M1', type: 'read' },
		content: [
			node('participants', {}, [
				node('participant', { key: '628111@s.whatsapp.net', message_id: 'M1' }),
				node('participant', { key: '628111@s.whatsapp.net', message_id: 'M1' })
			])
		]
	})
	await tick(30)
	assert.equal(receipts.flatMap((event) => event.receipts).length, 1)
	svc.dispose()
})

test('HB-657 addendum 8: a devices notification binds each device to the sender domain', async () => {
	const calls = []
	const port = new FakeNotifPort()
	const svc = new NotificationsService(port, new TypedBus(), { onDevicesUpdate: (update) => calls.push(update) })
	svc.start()
	port.inject(
		notif({ from: '628111@s.whatsapp.net', id: 'N3', type: 'devices' }, [
			node('add', {}, [
				node('device', { jid: '628111@newsletter' }),
				node('device', { jid: '628111@g.us' }),
				node('device', { jid: '628111@broadcast' }),
				node('device', { jid: '628111@lid' }),
				node('device', { jid: '628111:5@s.whatsapp.net' }),
				node('device', { jid: '628222@s.whatsapp.net' })
			])
		])
	)
	assert.equal(calls.length, 1)
	assert.deepEqual(calls[0].devices, ['628111:5@s.whatsapp.net'])
	// Control: a LID sender's LID device passes; the same
	// userpart on the phone-number domain does not.
	port.inject(
		notif({ from: '6212345@lid', id: 'N4', type: 'devices' }, [
			node('update', {}, [
				node('device', { jid: '6212345:2@lid' }),
				node('device', { jid: '6212345@s.whatsapp.net' })
			])
		])
	)
	assert.equal(calls.length, 2)
	assert.deepEqual(calls[1].devices, ['6212345:2@lid'])
	assert.equal(calls[1].user, '6212345@lid')
	svc.dispose()
})
