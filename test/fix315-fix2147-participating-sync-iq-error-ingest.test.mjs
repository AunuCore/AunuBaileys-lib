// fix2147 (HB-520 addendum 4): the participating-sync
// handlers checked only sync.kind and a result object, so
// an iq error stanza (or a result record carrying
// acknowledged:false / a non-empty error) beside an empty
// container read as a complete empty participating
// answer: the whole cache evicted and a
// group-participants.update remove emitted per cached
// group/community. Ingest now takes the fetch path's
// requireIqResult judgement plus the definitive-field
// judgement; a refused result ingests nothing. Offline.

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
const groupsAnswer = (groups) => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'groups', attrs: {}, content: groups }]
})
const communityNode = (subject) => ({
	tag: 'community',
	attrs: { id: '120363000000000001', subject, size: '1' },
	content: [{ tag: 'participant', attrs: { jid: '628111@s.whatsapp.net' }, content: [] }]
})
const communitiesAnswer = (communities) => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'communities', attrs: {}, content: communities }]
})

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
	const rig = makeRig(GroupsService, groupsAnswer([groupNode('SEED')]))
	const data = await rig.service.fetchAllParticipating()
	assert.equal(data[GROUP_ID]?.subject, 'SEED', 'control: the seed fetch caches the group')
	assert.equal(rig.removes().length, 0, 'control: seeding emits no remove')
	return rig
}

const seededCommunities = async () => {
	const rig = makeRig(CommunitiesService, communitiesAnswer([communityNode('SEED')]))
	const data = await rig.service.communityFetchAllParticipating()
	assert.equal(data[COMMUNITY_ID]?.subject, 'SEED', 'control: the seed fetch answers the community')
	assert.equal(rig.removes().length, 0, 'control: seeding emits no remove')
	return rig
}

test('fix2147: control — a lawful empty groups sync still evicts and names the departure', async () => {
	const rig = await seededGroups()
	rig.sync({ kind: 'groups', result: groupsAnswer([]) })
	assert.deepEqual(rig.removes().map((entry) => entry.payload.id), [GROUP_ID])
})

test('fix2147: contrast — a fetch answering an iq error rejects iq/error and keeps the cache', async () => {
	const rig = await seededGroups()
	rig.answers.push({ tag: 'iq', attrs: { type: 'error' }, content: [{ tag: 'groups', attrs: {}, content: [] }] })
	await assert.rejects(rig.service.fetchAllParticipating(), (error) => error.code === 'iq/error')
	assert.equal(rig.removes().length, 0)
	assert.equal((await rig.service.getGroupMetadata(GROUP_ID)).subject, 'SEED', 'the cached record survives')
})

const refusedGroupSyncs = [
	['iq type=error beside an empty container', () => ({ kind: 'groups', result: { tag: 'iq', attrs: { type: 'error' }, content: [{ tag: 'groups', attrs: {}, content: [] }] } })],
	['iq with an error child beside an empty container', () => ({ kind: 'groups', result: { tag: 'iq', attrs: { type: 'result' }, content: [{ tag: 'error', attrs: { code: '500' } }, { tag: 'groups', attrs: {}, content: [] }] } })],
	['result record acknowledged:false', () => ({ kind: 'groups', result: { ...groupsAnswer([]), acknowledged: false } })],
	['result record with a non-empty error', () => ({ kind: 'groups', result: { ...groupsAnswer([]), error: 'refused' } })],
	['sync record acknowledged:false', () => ({ kind: 'groups', acknowledged: false, result: groupsAnswer([]) })],
	['result content array with a non-empty error', () => {
		const result = groupsAnswer([])
		result.content.error = 'refused'
		return { kind: 'groups', result }
	}]
]

for (const [label, makeSync] of refusedGroupSyncs) {
	test(`fix2147: groups sync ingests nothing on ${label}`, async () => {
		const rig = await seededGroups()
		rig.sync(makeSync())
		assert.equal(rig.removes().length, 0, 'no departure is named')
		assert.equal((await rig.service.getGroupMetadata(GROUP_ID)).subject, 'SEED', 'the cached record survives')
		rig.sync({ kind: 'groups', result: groupsAnswer([]) })
		assert.deepEqual(rig.removes().map((entry) => entry.payload.id), [GROUP_ID], 'a later lawful empty sync still evicts')
	})
}

test('fix2147: control — a lawful empty communities sync still evicts and names the departure', async () => {
	const rig = await seededCommunities()
	rig.sync({ kind: 'communities', result: communitiesAnswer([]) })
	assert.deepEqual(rig.removes().map((entry) => entry.payload.id), [COMMUNITY_ID])
})

const refusedCommunitySyncs = [
	['iq type=error beside an empty container', () => ({ kind: 'communities', result: { tag: 'iq', attrs: { type: 'error' }, content: [{ tag: 'communities', attrs: {}, content: [] }] } })],
	['result record acknowledged:false', () => ({ kind: 'communities', result: { ...communitiesAnswer([]), acknowledged: false } })],
	['result record with a non-empty error', () => ({ kind: 'communities', result: { ...communitiesAnswer([]), error: 'refused' } })]
]

for (const [label, makeSync] of refusedCommunitySyncs) {
	test(`fix2147: communities sync ingests nothing on ${label}`, async () => {
		const rig = await seededCommunities()
		rig.sync(makeSync())
		assert.equal(rig.removes().length, 0, 'no departure is named')
		rig.sync({ kind: 'communities', result: communitiesAnswer([]) })
		assert.deepEqual(rig.removes().map((entry) => entry.payload.id), [COMMUNITY_ID], 'the seen community was retained, so a later lawful empty sync still evicts it')
	})
}
