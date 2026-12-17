// fix327-c3-mutator-epoch — batch 3.0.27 item 8
// (HB-631 addendum 24): a multi-await mutator pinned the
// lifecycle epoch once at its head, so a dispose -> start
// cycle landing between its awaits let the later write
// depart into the new lifecycle while the emit and cache
// invalidation stayed gated on the old epoch — the write
// landed silently. The epoch now re-pins immediately
// before each write that follows an earlier await (the
// settingUpdate addendum 20 shape). Trials fail without
// the fix; controls pin the ordinary publish.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'
import { GroupsService } from '../dist/esm/services/groups.js'

const GROUP = '120363000000000002@g.us'
const ACTOR = '628111@s.whatsapp.net'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const iq = (content = []) => node('iq', { type: 'result' }, content)
const groupNode = (id = GROUP) =>
	node('group', { id, subject: 'S', creator: ACTOR, creation: '1700000000' }, [node('participant', { jid: ACTOR, type: 'superadmin' })])
const communityNode = (id = GROUP) =>
	node('community', { id, subject: 'S', creator: ACTOR, creation: '1700000000' }, [node('participant', { jid: ACTOR, type: 'superadmin' })])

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

const childTag = (queried) => queried?.content?.[0]?.tag

test('item 8: updateDescription crossing dispose -> start still publishes its write', async () => {
	const bus = new TypedBus()
	const events = []
	bus.on('groups.update', (payload) => events.push(payload))
	const port = new FakeQueryPort((queried) => {
		if (childTag(queried) === 'query') {
			return iq([groupNode()])
		}

		return iq([])
	})
	const service = new GroupsService(port, bus)
	await service.getGroupMetadata(GROUP)
	const pending = service.updateDescription(GROUP, 'New desc')
	// The metadata read resolved from cache; the cycle
	// lands before the write departs.
	service.dispose()
	service.start()
	await pending
	const writes = port.queries.filter((queried) => childTag(queried) === 'description')
	assert.equal(writes.length, 1, 'the write departed in the new lifecycle')
	const published = events.flatMap((payload) => payload.groups).filter((group) => group.description === 'New desc')
	assert.equal(published.length, 1, 'the landed write must publish into the lifecycle it departed in')
	service.dispose()
})

test('item 8 control: updateDescription without a lifecycle cycle publishes once', async () => {
	const bus = new TypedBus()
	const events = []
	bus.on('groups.update', (payload) => events.push(payload))
	const port = new FakeQueryPort((queried) => (childTag(queried) === 'query' ? iq([groupNode()]) : iq([])))
	const service = new GroupsService(port, bus)
	await service.updateDescription(GROUP, 'Plain desc')
	const published = events.flatMap((payload) => payload.groups).filter((group) => group.description === 'Plain desc')
	assert.equal(published.length, 1)
	service.dispose()
})

test('item 8: participantsUpdate batches after a dispose -> start cycle still publish', async () => {
	const bus = new TypedBus()
	const events = []
	bus.on('group-participants.update', (payload) => events.push(payload))
	let service
	let addQueries = 0
	const port = new FakeQueryPort((queried) => {
		if (childTag(queried) !== 'add') {
			return iq([])
		}

		addQueries += 1
		if (addQueries === 1) {
			// The cycle lands while batch one is in flight;
			// batch two departs in the new lifecycle.
			service.dispose()
			service.start()
		}

		const batch = queried.content[0].content ?? []
		return iq([node('add', {}, batch.map((entry) => node('participant', { jid: entry.attrs.jid })))])
	})
	service = new GroupsService(port, bus)
	const participants = Array.from({ length: 1025 }, (_, index) => `${6281000000 + index}@s.whatsapp.net`)
	const outcomes = await service.participantsUpdate(GROUP, participants, 'add')
	assert.equal(outcomes.length, 1025)
	assert.ok(outcomes.every((outcome) => outcome.status === '200'))
	const lastParticipant = participants[1024]
	const published = events.flatMap((payload) => payload.participants ?? [])
	assert.ok(published.includes(lastParticipant), 'the second batch landed in the new lifecycle and must publish there')
	service.dispose()
})

test('item 8 mirror: communityUpdateDescription crossing dispose -> start still publishes', async () => {
	const bus = new TypedBus()
	const events = []
	bus.on('groups.update', (payload) => events.push(payload))
	let service
	const port = new FakeQueryPort((queried) => {
		if (childTag(queried) === 'query') {
			service.dispose()
			service.start()
			return iq([communityNode()])
		}

		return iq([])
	})
	service = new CommunitiesService(port, bus)
	await service.communityUpdateDescription(GROUP, 'Community desc')
	const published = events.flatMap((payload) => payload.groups).filter((group) => group.description === 'Community desc')
	assert.equal(published.length, 1, 'the landed write must publish into the lifecycle it departed in')
	service.dispose()
})
