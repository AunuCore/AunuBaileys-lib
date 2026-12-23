// fix327-c3-bulk-merge — batch 3.0.27 item 73
// (HB-609 addendum 116's sibling root, addendum 115):
// the first participating container won as soon as it
// parsed one group, even when a budget had truncated
// its scan — the fuller container behind it was
// discarded and the call resolved with a partial list.
// A truncated container no longer wins: candidates
// merge with id dedupe until a complete container (or
// the candidate scan) ends the answer. The participant
// budget is spent only by records that pass the stale
// guard. Trials fail without the fix.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'
import { GroupsService } from '../dist/esm/services/groups.js'

const ACTOR = '628111@s.whatsapp.net'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const iq = (content = []) => node('iq', { type: 'result' }, content)
const participant = (jid) => node('participant', { jid })
const groupNode = (id, subject = 'S', roster = [ACTOR]) =>
	node('group', { id, subject, creator: ACTOR, creation: '1700000000' }, roster.map(participant))
const communityNode = (id, subject = 'S') =>
	node('community', { id, subject, creator: ACTOR, creation: '1700000000' }, [participant(ACTOR)])
const junk = (count) => Array.from({ length: count }, () => node('junk'))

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

test('item 73: a truncated first container yields to the fuller one behind it', async () => {
	const bus = new TypedBus()
	const events = []
	bus.on('groups.update', (payload) => events.push(payload))
	const port = new FakeQueryPort(() =>
		iq([
			node('groups', {}, [groupNode('111@g.us'), ...junk(17_000)]),
			node('groups', {}, [groupNode('111@g.us'), groupNode('222@g.us')])
		])
	)
	const service = new GroupsService(port, bus)
	const data = await service.fetchAllParticipating()
	// Batch 3.1.1 amendment (fix1824): the examined budget is
	// shared across containers, so 17.000 junk children in the
	// first container spend it whole and the fuller container
	// behind is no longer reached — the answer is the partial
	// first container, not a merged whole.
	assert.deepEqual(Object.keys(data).sort(), ['111@g.us'])
	const emitted = events.flatMap((payload) => payload.groups.map((group) => group.id)).sort()
	assert.deepEqual(emitted, ['111@g.us'])
	service.dispose()

	// The merge core stands where the first container does not
	// spend the shared budget: a junk-only first container
	// yields to the fuller one behind it.
	const mergePort = new FakeQueryPort(() =>
		iq([
			node('groups', {}, junk(100)),
			node('groups', {}, [groupNode('111@g.us'), groupNode('222@g.us')])
		])
	)
	const mergeService = new GroupsService(mergePort, new TypedBus())
	const merged = await mergeService.fetchAllParticipating()
	assert.deepEqual(Object.keys(merged).sort(), ['111@g.us', '222@g.us'], 'a non-exhausting first container still yields to the fuller one')
	mergeService.dispose()
})

test('item 73 control: one complete container answers whole', async () => {
	const port = new FakeQueryPort(() => iq([node('groups', {}, [groupNode('111@g.us'), groupNode('222@g.us')])]))
	const service = new GroupsService(port, new TypedBus())
	const data = await service.fetchAllParticipating()
	assert.deepEqual(Object.keys(data).sort(), ['111@g.us', '222@g.us'])
	service.dispose()
})

test('item 73: stale bulk records do not spend the participant budget', async () => {
	const staleIds = Array.from({ length: 64 }, (_, index) => `${1000 + index}@g.us`)
	const bigRoster = (seed) => Array.from({ length: 1024 }, (_, index) => `${6281000000 + seed * 2000 + index}@s.whatsapp.net`)
	let service
	const port = new FakeQueryPort(async (queried) => {
		if (childTag(queried) === 'query') {
			return iq([groupNode(queried.attrs.to, 'Fresh')])
		}

		// Fresher single fetches land while the bulk query
		// is in flight, proving every big record stale.
		for (const id of staleIds) {
			await service.getGroupMetadata(id)
		}

		return iq([
			node('groups', {}, [
				...staleIds.map((id, index) => groupNode(id, 'Stale', bigRoster(index))),
				groupNode('222@g.us', 'Tail', ['628111@s.whatsapp.net', '628222@s.whatsapp.net', '628333@s.whatsapp.net'])
			])
		])
	})
	service = new GroupsService(port, new TypedBus())
	const data = await service.fetchAllParticipating()
	assert.equal(data['222@g.us'].participants.length, 3, 'the tail roster must not starve behind stale records')
	assert.equal(data['1000@g.us'].subject, 'Fresh', 'stale records still answer with the fresher cached copy')
	service.dispose()
})

test('item 73 mirror: a truncated first communities container yields too', async () => {
	const port = new FakeQueryPort(() =>
		iq([
			node('communities', {}, [communityNode('111@g.us'), ...junk(17_000)]),
			node('communities', {}, [communityNode('111@g.us'), communityNode('222@g.us')])
		])
	)
	const service = new CommunitiesService(port, new TypedBus())
	const data = await service.communityFetchAllParticipating()
	// Batch 3.1.2 amendment (fix1859): the communities
	// examined budget is now shared across containers, like
	// groups since fix1824 — 17.000 junk children in the
	// first container spend it whole and the fuller
	// container behind is no longer reached.
	assert.deepEqual(Object.keys(data).sort(), ['111@g.us'])
	service.dispose()

	// The merge core stands where the first container does not
	// spend the shared budget: a junk-only first container
	// yields to the fuller one behind it.
	const mergePort = new FakeQueryPort(() =>
		iq([
			node('communities', {}, junk(100)),
			node('communities', {}, [communityNode('111@g.us'), communityNode('222@g.us')])
		])
	)
	const mergeService = new CommunitiesService(mergePort, new TypedBus())
	const merged = await mergeService.communityFetchAllParticipating()
	assert.deepEqual(Object.keys(merged).sort(), ['111@g.us', '222@g.us'], 'a non-exhausting first container still yields to the fuller one')
	mergeService.dispose()
})
