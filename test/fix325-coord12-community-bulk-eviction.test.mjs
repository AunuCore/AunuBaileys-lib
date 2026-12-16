// fix325-coord12-community-bulk-eviction.test.mjs — batch 3.0.25
// COORD12 item 371 (HB-795 addendum 60): communityFetchAllParticipating
// invalidated only the ids present in the bulk answer, so a
// community the account had left kept its pre-leave group-cache
// entry forever (the group bulk pass's addendum 54 eviction,
// mirrored). A complete bulk answer now evicts absent seen ids;
// a truncated scan evicts nothing.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'
import { GroupsService } from '../dist/esm/services/groups.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const iqResult = (content, attrs = {}) => node('iq', { type: 'result', ...attrs }, content)

const X = '120363000000000001@g.us'
const Y = '120363000000000002@g.us'

const communityNode = (jid, subject) =>
	node('community', { id: jid.split('@')[0], subject }, [node('parent')])

const makeRig = () => {
	const state = { metadataQueries: 0, bulkAnswers: [] }
	const port = {
		async query(sent) {
			const child = sent.content[0]
			if (child.tag === 'query') {
				state.metadataQueries += 1
				return iqResult([node('group', { id: sent.attrs.to.split('@')[0], subject: 'Cached Subject' })])
			}

			if (child.tag === 'participating') {
				return state.bulkAnswers.shift()
			}

			throw new Error(`unexpected query child ${child.tag}`)
		},
		sendNode() {},
		onNode() {
			return () => {}
		},
		state() {
			return 'registered'
		},
		creds() {
			return undefined
		}
	}
	const bus = new TypedBus()
	const groups = new GroupsService(port, bus)
	const communities = new CommunitiesService(port, bus)
	return { state, groups, communities }
}

test('item 371: a complete bulk answer evicts a seen community it no longer names', async () => {
	const { state, groups, communities } = makeRig()
	const first = await groups.getGroupMetadata(X)
	assert.equal(first.subject, 'Cached Subject')
	assert.equal(state.metadataQueries, 1)

	// X is seen participating; the bulk refresh invalidates
	// its cache entry, so the next read refetches.
	state.bulkAnswers.push(iqResult([node('communities', {}, [communityNode(X, 'Cached Subject')])]))
	await communities.communityFetchAllParticipating()
	await groups.getGroupMetadata(X)
	assert.equal(state.metadataQueries, 2)

	// A complete empty bulk proves the membership ended:
	// the cached entry must go, so the next read refetches.
	state.bulkAnswers.push(iqResult([node('communities', {}, [])]))
	const empty = await communities.communityFetchAllParticipating()
	assert.deepEqual(empty, {})
	await groups.getGroupMetadata(X)
	assert.equal(state.metadataQueries, 3, 'absent seen community must be evicted, not served from cache')
})

test('item 371 control: a truncated bulk scan evicts nothing', async () => {
	const { state, groups, communities } = makeRig()
	await groups.getGroupMetadata(X)
	state.bulkAnswers.push(iqResult([node('communities', {}, [communityNode(X, 'Cached Subject')])]))
	await communities.communityFetchAllParticipating()
	await groups.getGroupMetadata(X)
	assert.equal(state.metadataQueries, 2)

	// The scan budget cuts this answer short (junk past the
	// examined cap), so X's absence proves nothing.
	const junk = Array.from({ length: 16_400 }, () => node('junk'))
	state.bulkAnswers.push(iqResult([node('communities', {}, [communityNode(Y, 'Other'), ...junk])]))
	await communities.communityFetchAllParticipating()
	const served = await groups.getGroupMetadata(X)
	assert.equal(served.subject, 'Cached Subject')
	assert.equal(state.metadataQueries, 2, 'truncated bulk must not evict')
})

test('item 371 control: a present community is not evicted by the same bulk', async () => {
	const { state, groups, communities } = makeRig()
	state.bulkAnswers.push(iqResult([node('communities', {}, [communityNode(X, 'Cached Subject')])]))
	await communities.communityFetchAllParticipating()
	state.bulkAnswers.push(iqResult([node('communities', {}, [communityNode(X, 'Cached Subject'), communityNode(Y, 'Other')])]))
	await communities.communityFetchAllParticipating()
	// X was present in both bulks; only the ordinary
	// present-id invalidation applies — one refetch, then
	// the cache serves again.
	await groups.getGroupMetadata(X)
	assert.equal(state.metadataQueries, 1)
	await groups.getGroupMetadata(X)
	assert.equal(state.metadataQueries, 1)
})
