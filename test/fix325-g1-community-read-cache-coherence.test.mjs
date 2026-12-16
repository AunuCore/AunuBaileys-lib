// fix325-g1-community-read-cache-coherence.test.mjs — batch 3.0.25 G1
// item 203 (HB-865 addendum 5): fresh community reads never refreshed the group cache — the upsert was ignored by the merge and the stale entry served without bound
// Trials fail without the fix; controls pin healthy input.


import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'

import { CommunitiesService } from '../dist/esm/services/communities.js'
import { GroupsService } from '../dist/esm/services/groups.js'

const GROUP = '120363000000000111@g.us'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const groupNode = (subject) =>
	node('group', { id: '120363000000000111', subject, size: '1' }, [node('participant', { jid: '628111@s.whatsapp.net' })])
const communityNode = (subject) =>
	node('community', { id: '120363000000000111', subject, size: '1' }, [node('parent', {}), node('participant', { jid: '628111@s.whatsapp.net' })])

const makePair = () => {
	let groupQueries = 0
	let communitySubject = 'Beta'
	let communityQueryPending = false
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: async (stanza) => {
			const child = stanza.content?.[0]
			if (child?.tag === 'participating') {
				return node('iq', { type: 'result' }, [node('communities', {}, [communityNode(communitySubject)])])
			}

			if (communityQueryPending && stanza.attrs?.to === GROUP && child?.tag === 'query') {
				communityQueryPending = false
				return node('iq', { type: 'result' }, [communityNode(communitySubject)])
			}

			if (stanza.attrs?.to === GROUP && child?.tag === 'query') {
				groupQueries += 1
				return node('iq', { type: 'result' }, [groupNode(groupQueries === 1 ? 'Alpha' : communitySubject)])
			}

			return node('iq', { type: 'result' }, [communityNode(communitySubject)])
		}
	}
	const bus = new TypedBus()
	const groups = new GroupsService(port, bus)
	const communities = new CommunitiesService(port, bus)
	return {
		groups,
		communities,
		groupQueries: () => groupQueries,
		markCommunityQuery: () => {
			communityQueryPending = true
		}
	}
}

test('item 203: a fresh community metadata read invalidates the stale group cache', async () => {
	const { groups, communities, groupQueries, markCommunityQuery } = makePair()
	assert.equal((await groups.getGroupMetadata(GROUP)).subject, 'Alpha')
	assert.equal(groupQueries(), 1)
	markCommunityQuery()
	assert.equal((await communities.communityMetadata(GROUP)).subject, 'Beta')
	const after = await groups.getGroupMetadata(GROUP)
	assert.equal(groupQueries(), 2, 'the community read dropped the stale entry')
	assert.equal(after.subject, 'Beta')
	groups.dispose()
	communities.dispose()
})

test('item 203: a fresh community bulk read invalidates the stale group cache', async () => {
	const { groups, communities, groupQueries } = makePair()
	assert.equal((await groups.getGroupMetadata(GROUP)).subject, 'Alpha')
	const bulk = await communities.communityFetchAllParticipating()
	assert.equal(bulk[GROUP].subject, 'Beta')
	const after = await groups.getGroupMetadata(GROUP)
	assert.equal(groupQueries(), 2, 'the bulk read dropped the stale entry')
	assert.equal(after.subject, 'Beta')
	groups.dispose()
	communities.dispose()
})

test('item 203 control: without a community read the cache still serves', async () => {
	const { groups, communities, groupQueries } = makePair()
	await groups.getGroupMetadata(GROUP)
	await groups.getGroupMetadata(GROUP)
	assert.equal(groupQueries(), 1)
	groups.dispose()
	communities.dispose()
})
