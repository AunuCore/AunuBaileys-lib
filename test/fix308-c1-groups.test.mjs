// fix308-c1-groups.test.mjs — Batch C1 regression tests for release
// 3.0.8 (src/services/groups.ts):
// - HB-871: the seven GroupsService mutators emitted their events
//   with the caller's RAW group id while the wire query and the
//   metadata cache are keyed by the normalized @g.us form — hosts
//   keying by the normalized id silently missed every update.
// - HB-882: createGroup lost a group that already existed on the
//   server when the success response was malformed; the error now
//   carries the create's facts + the recovery route.
// - HB-883: acceptInvite lost the joined group's jid the same way;
//   the error now carries the spent invite code + recovery route.
// - HB-865 (+ add. 2): settingUpdate's two sequential writes only
//   invalidated + emitted when BOTH succeeded; a confirmed first
//   write followed by a failed second left a stale cache, no event,
//   and no way to tell "nothing applied" from "half applied".
// - HB-865 add. 1: six more mutators invalidated only on full
//   success — a response lost after the server applied the write
//   left the no-TTL cache serving pre-write state forever.
// - HB-866: participantsUpdate threw away the successful batches'
//   outcomes when a later batch failed, and left the cache stale.
//
// Fully offline, against a fake SessionPort with a small simulated
// server state so read-backs prove what the cache serves.
import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { GroupsService } from '../dist/esm/services/groups.js'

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

const ME = '628111@s.whatsapp.net'
const OTHER = '628222@s.whatsapp.net'
const GID = '12345@g.us'
const BARE = '12345'

const collectEvents = (bus) => {
	const events = []
	for (const name of ['groups.update', 'groups.upsert', 'group-participants.update']) {
		bus.on(name, (payload) => events.push({ name, payload }))
	}

	return events
}

/**
 * A rig whose responder applies every mutator query to a simulated
 * server state before answering, so a later metadata read reports
 * what the server actually holds. Tags in `failAfterApply` apply
 * their effect and then lose the response; tags in
 * `failBeforeApply` are rejected outright.
 */
const makeRig = () => {
	const port = new FakePort()
	const bus = new TypedBus()
	const events = collectEvents(bus)
	const groups = new GroupsService(port, bus)
	const server = {
		subject: 'OLD',
		description: 'OLD DESC',
		ephemeral: 0,
		joinApproval: false,
		memberAddMode: 'admin',
		announce: false,
		restrict: false,
		participants: [ME, OTHER]
	}
	const failAfterApply = new Set()
	const failBeforeApply = new Set()
	const renderGroup = () =>
		node('group', { id: '12345', subject: server.subject, creator: ME, creation: '1700000000', size: String(server.participants.length) }, [
			...server.participants.map((jid) => node('participant', { jid })),
			node('description', { id: 'desc-1' }, [node('body', {}, new TextEncoder().encode(server.description))]),
			...(server.ephemeral > 0 ? [node('ephemeral', { expiration: String(server.ephemeral) })] : []),
			...(server.joinApproval ? [node('membership_approval_mode', {}, [])] : []),
			...(server.announce ? [node('announcement', {}, [])] : []),
			...(server.restrict ? [node('locked', {}, [])] : []),
			node('member_add_mode', {}, server.memberAddMode === 'all_member' ? 'all_member_add' : 'admin_add')
		])
	port.responder = (queried) => {
		const child = queried.content?.[0]
		const tag = child?.tag
		if (tag === 'query') {
			return iqResult([renderGroup()])
		}

		if (failBeforeApply.has(tag)) {
			throw new KernelError('transport/closed', `simulated rejection of <${tag}>`)
		}

		if (tag === 'leave') {
			server.participants = server.participants.filter((jid) => jid !== ME)
		} else if (tag === 'subject') {
			server.subject = new TextDecoder().decode(child.content)
		} else if (tag === 'description') {
			server.description = child.content ? new TextDecoder().decode(child.content[0].content) : ''
		} else if (tag === 'ephemeral') {
			server.ephemeral = Number(child.attrs.expiration)
		} else if (tag === 'not_ephemeral') {
			server.ephemeral = 0
		} else if (tag === 'membership_approval_mode') {
			server.joinApproval = child.content[0].attrs.state === 'on'
		} else if (tag === 'member_add_mode') {
			server.memberAddMode = child.content === 'all_member_add' ? 'all_member' : 'admin'
		} else if (tag === 'announcement') {
			server.announce = true
		} else if (tag === 'not_announcement') {
			server.announce = false
		} else if (tag === 'locked') {
			server.restrict = true
		} else if (tag === 'unlocked') {
			server.restrict = false
		}

		if (failAfterApply.has(tag)) {
			throw new KernelError('transport/closed', 'simulated-transport-lost-after-apply')
		}

		return iqResult([])
	}
	const metadataQueries = () => port.queries.filter((entry) => entry.content?.[0]?.tag === 'query').length
	return { port, events, groups, server, failAfterApply, failBeforeApply, metadataQueries }
}

// ---- HB-871: emits carry the normalized group id ------------------------------

test('HB-871: every mutator emit carries the normalized @g.us id when called with a bare id', async () => {
	const { events, groups } = makeRig()
	await groups.updateSubject(BARE, 'New Subject')
	await groups.updateDescription(BARE, 'New Desc')
	await groups.settingUpdate(BARE, { announce: true })
	await groups.toggleEphemeral(BARE, 3600)
	await groups.joinApprovalMode(BARE, true)
	await groups.memberAddMode(BARE, 'all_member')
	// The description emit also carries its fresh descriptionId
	// (batch 3.0.20 G49); every emit still names the normalized id.
	assert.equal(typeof events[1].payload.groups[0].descriptionId, 'string')
	delete events[1].payload.groups[0].descriptionId
	assert.deepEqual(events, [
		{ name: 'groups.update', payload: { groups: [{ id: GID, subject: 'New Subject' }] } },
		{ name: 'groups.update', payload: { groups: [{ id: GID, description: 'New Desc' }] } },
		{ name: 'groups.update', payload: { groups: [{ id: GID, announce: true }] } },
		{ name: 'groups.update', payload: { groups: [{ id: GID, ephemeralDuration: 3600 }] } },
		{ name: 'groups.update', payload: { groups: [{ id: GID, joinApprovalMode: true }] } },
		{ name: 'groups.update', payload: { groups: [{ id: GID, memberAddMode: 'all_member' }] } }
	])
})

test('HB-871: participantsUpdate emits group-participants.update with the normalized id for a bare id', async () => {
	const port = new FakePort()
	port.responder = (queried) => {
		const child = queried.content?.[0]
		return iqResult([node('add', {}, child.content.map((entry) => node('participant', { jid: entry.attrs.jid })))])
	}
	const bus = new TypedBus()
	const events = collectEvents(bus)
	const groups = new GroupsService(port, bus)
	const outcomes = await groups.participantsUpdate(BARE, [OTHER], 'add')
	assert.deepEqual(outcomes, [{ jid: OTHER, status: '200' }])
	assert.deepEqual(events, [{ name: 'group-participants.update', payload: { id: GID, participants: [OTHER], action: 'add' } }])
})

test('HB-871 control: a full @g.us id emits unchanged', async () => {
	const { events, groups } = makeRig()
	await groups.updateSubject(GID, 'Same')
	assert.deepEqual(events, [{ name: 'groups.update', payload: { groups: [{ id: GID, subject: 'Same' }] } }])
})

// ---- HB-882: createGroup on a malformed success response ----------------------

test('HB-882: a malformed create success response throws with the create facts and recovery route attached', async () => {
	for (const response of [iqResult([]), iqResult([node('group', { subject: 'No Id' }, [])])]) {
		const port = new FakePort()
		port.responder = () => response
		const bus = new TypedBus()
		const events = collectEvents(bus)
		const groups = new GroupsService(port, bus)
		await assert.rejects(
			() => groups.createGroup('My Group', [OTHER]),
			(err) => {
				assert.ok(err instanceof KernelError)
				assert.equal(err.code, 'groups/invalid-response')
				assert.equal(err.context.subject, 'My Group')
				assert.deepEqual(err.context.participants, [OTHER])
				assert.equal(err.context.recovery, 'fetchAllParticipating')
				return true
			}
		)
		assert.deepEqual(events, [], 'no groups.upsert may be emitted for an unidentified group')
	}
})

test('HB-882 control: a well-formed create response resolves, emits and caches as before', async () => {
	const port = new FakePort()
	port.responder = () =>
		iqResult([
			node('group', { id: '12345', subject: 'My Group', creator: ME, creation: '1700000000', size: '1' }, [node('participant', { jid: OTHER })])
		])
	const bus = new TypedBus()
	const events = collectEvents(bus)
	const groups = new GroupsService(port, bus)
	const metadata = await groups.createGroup('My Group', [OTHER])
	assert.equal(metadata.id, GID)
	assert.equal(events.length, 1)
	assert.equal(events[0].name, 'groups.upsert')
	const cached = await groups.getGroupMetadata(GID)
	assert.equal(cached.subject, 'My Group')
	assert.equal(port.queries.length, 1, 'the created metadata was cached — no second query')
})

// ---- HB-883: acceptInvite on a malformed success response ---------------------

test('HB-883: a malformed accept-invite response throws with the spent invite code and recovery route attached', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const groups = new GroupsService(port, new TypedBus())
	await assert.rejects(
		() => groups.acceptInvite('INVITE42'),
		(err) => {
			assert.ok(err instanceof KernelError)
			assert.equal(err.code, 'groups/invalid-response')
			assert.equal(err.context.inviteCode, 'INVITE42')
			assert.equal(err.context.recovery, 'fetchAllParticipating')
			return true
		}
	)
})

test('HB-883 control: a well-formed accept-invite response still returns the joined jid', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([node('group', { jid: '999@g.us' })])
	const groups = new GroupsService(port, new TypedBus())
	assert.equal(await groups.acceptInvite('INVITE42'), '999@g.us')
})

// ---- HB-865 (+ add. 2): settingUpdate partial application ---------------------

test('HB-865: settingUpdate emits the confirmed first write and invalidates when the second write fails', async () => {
	const { events, groups, metadataQueries, failBeforeApply } = makeRig()
	await groups.getGroupMetadata(GID)
	assert.equal(metadataQueries(), 1, 'cache primed')
	failBeforeApply.add('locked')
	await assert.rejects(
		() => groups.settingUpdate(GID, { announce: true, restrict: true }),
		(err) => err instanceof KernelError && err.code === 'transport/closed'
	)
	assert.deepEqual(
		events,
		[{ name: 'groups.update', payload: { groups: [{ id: GID, announce: true }] } }],
		'the confirmed announce write is emitted on its own — no fabricated restrict, no silence'
	)
	const after = await groups.getGroupMetadata(GID)
	assert.equal(metadataQueries(), 2, 'the cache was invalidated, so the read-back refetched')
	assert.equal(after.announce, true, 'the read-back shows the first write really did apply')
	assert.equal(after.restrict, false)
})

test('HB-865: settingUpdate invalidates (but emits nothing) when the first write itself fails', async () => {
	const { events, groups, metadataQueries, failBeforeApply } = makeRig()
	await groups.getGroupMetadata(GID)
	failBeforeApply.add('announcement')
	await assert.rejects(() => groups.settingUpdate(GID, { announce: true, restrict: true }))
	assert.deepEqual(events, [], 'nothing was confirmed applied, so nothing is emitted')
	await groups.getGroupMetadata(GID)
	assert.equal(metadataQueries(), 2, 'an attempted write still invalidates — its response may have been lost after apply')
})

test('HB-865 control: a fully successful settingUpdate emits both keys once, as before', async () => {
	const { events, groups, server } = makeRig()
	await groups.settingUpdate(GID, { announce: true, restrict: true })
	assert.deepEqual(events, [{ name: 'groups.update', payload: { groups: [{ id: GID, announce: true, restrict: true }] } }])
	assert.equal(server.announce, true)
	assert.equal(server.restrict, true)
})

// ---- HB-865 add. 1: response lost after apply on the six mutators -------------

test('HB-865 add. 1: a response lost after apply invalidates the cache on all six mutators', async () => {
	const cases = [
		{
			tag: 'leave',
			run: (groups) => groups.leaveGroup(GID),
			check: (metadata) => assert.deepEqual(metadata.participants.map((entry) => entry.id), [OTHER], 'membership read-back is fresh')
		},
		{
			tag: 'subject',
			run: (groups) => groups.updateSubject(GID, 'NEW'),
			check: (metadata) => assert.equal(metadata.subject, 'NEW')
		},
		{
			tag: 'description',
			run: (groups) => groups.updateDescription(GID, 'NEW DESC'),
			check: (metadata) => assert.equal(metadata.description, 'NEW DESC')
		},
		{
			tag: 'ephemeral',
			run: (groups) => groups.toggleEphemeral(GID, 86400),
			check: (metadata) => assert.equal(metadata.ephemeralDuration, 86400)
		},
		{
			tag: 'membership_approval_mode',
			run: (groups) => groups.joinApprovalMode(GID, true),
			check: (metadata) => assert.equal(metadata.joinApprovalMode, true)
		},
		{
			tag: 'member_add_mode',
			run: (groups) => groups.memberAddMode(GID, 'all_member'),
			check: (metadata) => assert.equal(metadata.memberAddMode, 'all_member')
		}
	]
	for (const entry of cases) {
		const rig = makeRig()
		await rig.groups.getGroupMetadata(GID)
		assert.equal(rig.metadataQueries(), 1, `${entry.tag}: cache primed`)
		rig.failAfterApply.add(entry.tag)
		await assert.rejects(
			() => entry.run(rig.groups),
			(err) => err instanceof KernelError && err.code === 'transport/closed',
			`${entry.tag}: the lost response still rejects`
		)
		const after = await rig.groups.getGroupMetadata(GID)
		assert.equal(rig.metadataQueries(), 2, `${entry.tag}: the failed mutator invalidated, so the read-back refetched instead of serving stale cache`)
		entry.check(after)
	}
})

test('HB-865 add. 1 control: a successful mutator still emits and the read-back is fresh', async () => {
	const { events, groups } = makeRig()
	await groups.getGroupMetadata(GID)
	await groups.updateSubject(GID, 'NEW')
	assert.deepEqual(events, [{ name: 'groups.update', payload: { groups: [{ id: GID, subject: 'NEW' }] } }])
	const after = await groups.getGroupMetadata(GID)
	assert.equal(after.subject, 'NEW')
})

// ---- HB-866: participantsUpdate partial outcomes ------------------------------

const MANY = Array.from({ length: 1025 }, (_, index) => `628${String(100_000_000 + index)}@s.whatsapp.net`)

const makeBatchRig = (failSecondBatch) => {
	const port = new FakePort()
	const bus = new TypedBus()
	const events = collectEvents(bus)
	const groups = new GroupsService(port, bus)
	let addCalls = 0
	port.responder = (queried) => {
		const child = queried.content?.[0]
		if (child?.tag === 'query') {
			return iqResult([
				node('group', { id: '12345', subject: 'Batch Group', creator: ME, creation: '1700000000', size: '1' }, [node('participant', { jid: ME })])
			])
		}

		if (child?.tag === 'add') {
			addCalls += 1
			if (failSecondBatch && addCalls === 2) {
				throw new KernelError('transport/closed', 'simulated second-batch failure')
			}

			return iqResult([node('add', {}, child.content.map((entry) => node('participant', { jid: entry.attrs.jid })))])
		}

		return iqResult([])
	}
	const metadataQueries = () => port.queries.filter((entry) => entry.content?.[0]?.tag === 'query').length
	return { events, groups, metadataQueries }
}

test('HB-866: a failed second batch rejects with the first batch outcomes on the error and an invalidated cache', async () => {
	const { events, groups, metadataQueries } = makeBatchRig(true)
	await groups.getGroupMetadata(GID)
	assert.equal(metadataQueries(), 1, 'cache primed')
	await assert.rejects(
		() => groups.participantsUpdate(GID, MANY, 'add'),
		(err) => {
			assert.ok(err instanceof KernelError)
			assert.equal(err.code, 'transport/closed', 'the original failure code is preserved')
			assert.ok(Array.isArray(err.context.partialOutcomes), 'the earned outcomes ride the error context')
			assert.equal(err.context.partialOutcomes.length, 1024)
			assert.equal(err.context.partialOutcomes[0].jid, MANY[0])
			assert.equal(err.context.partialOutcomes[1023].jid, MANY[1023])
			return true
		}
	)
	assert.equal(events.length, 1, 'the successful first batch still emitted its update')
	assert.equal(events[0].payload.participants.length, 1024)
	await groups.getGroupMetadata(GID)
	assert.equal(metadataQueries(), 2, 'the cache was invalidated despite the throw')
})

test('HB-866 control: 1025 participants across two healthy batches resolve all outcomes', async () => {
	const { events, groups } = makeBatchRig(false)
	const outcomes = await groups.participantsUpdate(GID, MANY, 'add')
	assert.equal(outcomes.length, 1025)
	assert.equal(events.length, 2, 'one update per batch')
})
