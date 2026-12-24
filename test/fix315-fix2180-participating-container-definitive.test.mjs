// fix2180 (HB-520 addendum 5): fix2147 judged the
// participating result node, but a lawful iq answer whose
// <groups>/<communities> container (or the container's
// content array) carried acknowledged:false or a
// non-empty error beside an empty listing still read as
// a complete empty answer: mass cache eviction plus a
// remove per cached group/community, on the fetch and
// sync paths alike. A refused container is no container
// at all — a lawful container behind it still wins, and
// with none the invalid-response verdict speaks with the
// cache untouched. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { CommunitiesService } from '../dist/esm/services/communities.js'
import { GroupsService } from '../dist/esm/services/groups.js'

const GROUP_ID = '12345@g.us'
const COMMUNITY_ID = '120363000000000001@g.us'

const groupNode = (subject) => ({
	tag: 'group',
	attrs: { id: '12345', subject, size: '1' },
	content: [{ tag: 'participant', attrs: { jid: '628111@s.whatsapp.net' }, content: [] }]
})
const iqAnswer = (children) => ({ tag: 'iq', attrs: { type: 'result' }, content: children })
const groupsContainer = (groups, extra = {}) => ({ tag: 'groups', attrs: {}, content: groups, ...extra })
const communityNode = (subject) => ({
	tag: 'community',
	attrs: { id: '120363000000000001', subject, size: '1' },
	content: [{ tag: 'participant', attrs: { jid: '628111@s.whatsapp.net' }, content: [] }]
})
const communitiesContainer = (communities, extra = {}) => ({ tag: 'communities', attrs: {}, content: communities, ...extra })

const makeRig = (Service, seedAnswer) => {
	const events = []
	const answers = [seedAnswer]
	let handler
	const port = {
		query: async () => {
			if (answers.length === 0) {
				throw new Error('unexpected query')
			}

			return answers.shift()
		},
		onParticipatingSync: (syncHandler) => {
			handler = syncHandler
			return () => {}
		}
	}
	const bus = {
		on: () => () => {},
		emit: (event, payload) => {
			events.push({ event, payload })
		}
	}
	const service = new Service(port, bus)
	service.start()
	return {
		service,
		answers,
		sync: (sync) => handler(sync),
		removes: () => events.filter((entry) => entry.event === 'group-participants.update' && entry.payload.action === 'remove')
	}
}

const seededGroups = async () => {
	const rig = makeRig(GroupsService, iqAnswer([groupsContainer([groupNode('SEED')])]))
	assert.equal((await rig.service.fetchAllParticipating())[GROUP_ID]?.subject, 'SEED', 'control: the seed fetch caches the group')
	return rig
}

const seededCommunities = async () => {
	const rig = makeRig(CommunitiesService, iqAnswer([communitiesContainer([communityNode('SEED')])]))
	assert.equal((await rig.service.communityFetchAllParticipating())[COMMUNITY_ID]?.subject, 'SEED', 'control: the seed fetch answers the community')
	return rig
}

const refusedGroupContainers = [
	['container with a non-empty error', () => groupsContainer([], { error: 'refused' })],
	['container acknowledged:false', () => groupsContainer([], { acknowledged: false })],
	['container content array with a non-empty error', () => {
		const container = groupsContainer([])
		container.content.error = 'refused'
		return container
	}],
	['container content array acknowledged:false', () => {
		const container = groupsContainer([])
		container.content.acknowledged = false
		return container
	}]
]

test('fix2180: control — a lawful empty groups container resolves empty and evicts', async () => {
	const rig = await seededGroups()
	rig.answers.push(iqAnswer([groupsContainer([])]))
	assert.deepEqual(await rig.service.fetchAllParticipating(), {})
	assert.deepEqual(rig.removes().map((entry) => entry.payload.id), [GROUP_ID])
})

test('fix2180: contrast — no groups container at all refuses invalid-response, cache intact', async () => {
	const rig = await seededGroups()
	rig.answers.push(iqAnswer([]))
	await assert.rejects(rig.service.fetchAllParticipating(), (error) => error.code === 'groups/invalid-response')
	assert.equal(rig.removes().length, 0)
	assert.equal((await rig.service.getGroupMetadata(GROUP_ID)).subject, 'SEED')
})

for (const [label, makeContainer] of refusedGroupContainers) {
	test(`fix2180: groups fetch refuses on ${label} beside an empty listing`, async () => {
		const rig = await seededGroups()
		rig.answers.push(iqAnswer([makeContainer()]))
		await assert.rejects(rig.service.fetchAllParticipating(), (error) => error.code === 'groups/invalid-response')
		assert.equal(rig.removes().length, 0, 'no departure is named')
		assert.equal((await rig.service.getGroupMetadata(GROUP_ID)).subject, 'SEED', 'the cached record survives')
	})
}

test('fix2180: groups sync ingests nothing on a refused empty container', async () => {
	const rig = await seededGroups()
	rig.sync({ kind: 'groups', result: iqAnswer([groupsContainer([], { error: 'refused' })]) })
	assert.equal(rig.removes().length, 0)
	assert.equal((await rig.service.getGroupMetadata(GROUP_ID)).subject, 'SEED')
})

test('fix2180: a lawful groups container behind a refused one still wins', async () => {
	const rig = await seededGroups()
	rig.answers.push(iqAnswer([groupsContainer([], { acknowledged: false }), groupsContainer([groupNode('LAWFUL')])]))
	const data = await rig.service.fetchAllParticipating()
	assert.equal(data[GROUP_ID]?.subject, 'LAWFUL')
	assert.equal(rig.removes().length, 0)
})

const refusedCommunityContainers = [
	['container with a non-empty error', () => communitiesContainer([], { error: 'refused' })],
	['container acknowledged:false', () => communitiesContainer([], { acknowledged: false })],
	['container content array with a non-empty error', () => {
		const container = communitiesContainer([])
		container.content.error = 'refused'
		return container
	}]
]

test('fix2180: control — a lawful empty communities container resolves empty and evicts', async () => {
	const rig = await seededCommunities()
	rig.answers.push(iqAnswer([communitiesContainer([])]))
	assert.deepEqual(await rig.service.communityFetchAllParticipating(), {})
	assert.deepEqual(rig.removes().map((entry) => entry.payload.id), [COMMUNITY_ID])
})

test('fix2180: contrast — no communities container at all refuses invalid-response', async () => {
	const rig = await seededCommunities()
	rig.answers.push(iqAnswer([]))
	await assert.rejects(rig.service.communityFetchAllParticipating(), (error) => error.code === 'communities/invalid-response')
	assert.equal(rig.removes().length, 0)
})

for (const [label, makeContainer] of refusedCommunityContainers) {
	test(`fix2180: communities fetch refuses on ${label} beside an empty listing`, async () => {
		const rig = await seededCommunities()
		rig.answers.push(iqAnswer([makeContainer()]))
		await assert.rejects(rig.service.communityFetchAllParticipating(), (error) => error.code === 'communities/invalid-response')
		assert.equal(rig.removes().length, 0, 'no departure is named')
		rig.sync({ kind: 'communities', result: iqAnswer([communitiesContainer([])]) })
		assert.deepEqual(rig.removes().map((entry) => entry.payload.id), [COMMUNITY_ID], 'the seen community was retained')
	})
}

test('fix2180: a lawful communities container behind a refused one still wins', async () => {
	const rig = await seededCommunities()
	rig.answers.push(iqAnswer([communitiesContainer([], { error: 'refused' }), communitiesContainer([communityNode('LAWFUL')])]))
	const data = await rig.service.communityFetchAllParticipating()
	assert.equal(data[COMMUNITY_ID]?.subject, 'LAWFUL')
	assert.equal(rig.removes().length, 0)
})
