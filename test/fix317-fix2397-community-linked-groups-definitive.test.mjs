// fix2397 (HB-795 addendum 160): communityFetchLinkedGroups
// built its listing from a <sub_groups> container or
// <group> entry carrying a definitive refusal field. A
// definitive container now counts as no container and a
// definitive entry skips like an unrecorded one, so the
// communities/invalid-response verdicts answer when
// nothing lawful remains. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { CommunitiesService } from '../dist/esm/services/communities.js'

const node = (tag, attrs = {}, content, extra = {}) => ({
	tag,
	attrs,
	...(content !== undefined ? { content } : {}),
	...extra
})
const iqResult = (content) => node('iq', { type: 'result' }, content)

const COMMUNITY_JID = '120363000000000001@g.us'
const GROUP_JID = '120363000000000002@g.us'
const SUB_ID = '120363000000000010'

class FakePort {
	constructor(responder) {
		this.responder = responder
		this.queries = []
	}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		return this.responder(queriedNode)
	}

	sendNode() {}

	onNode() {
		return () => {}
	}

	state() {
		return 'registered'
	}
}

const invalidResponse = (err) => err && err.code === 'communities/invalid-response'
const subEntry = (extra = {}) => node('group', { id: SUB_ID, subject: 'Sub' }, undefined, extra)
const container = (entries, extra = {}) => node('sub_groups', {}, entries, extra)

// The first query is the caller's own group node, the
// second is the sub_groups listing.
const rigWith = (containers) =>
	new CommunitiesService(
		new FakePort((sent) => {
			if (sent.content[0].tag === 'query') {
				return iqResult([node('group', { id: '120363000000000002', subject: 'Caller' }, [node('parent')])])
			}

			return iqResult(containers)
		})
	)

test('fix2397 control: a lawful container and entry list the sub-group', async () => {
	const communities = rigWith([container([subEntry({ error: '' })], { error: 0 })])
	const result = await communities.communityFetchLinkedGroups(GROUP_JID)
	assert.deepEqual(result.linkedGroups, [{ id: `${SUB_ID}@g.us`, subject: 'Sub' }])
	communities.dispose()
})

test('fix2397: a definitive container states no listing', async () => {
	for (const extra of [{ error: 'not issued' }, { acknowledged: false }]) {
		const communities = rigWith([container([subEntry()], extra)])
		await assert.rejects(communities.communityFetchLinkedGroups(GROUP_JID), invalidResponse, JSON.stringify(extra))
		communities.dispose()
	}
})

test('fix2397: a definitive entry states no linked group', async () => {
	for (const extra of [{ error: 'not issued' }, { acknowledged: false }]) {
		const communities = rigWith([container([subEntry(extra)])])
		await assert.rejects(communities.communityFetchLinkedGroups(GROUP_JID), invalidResponse, JSON.stringify(extra))
		communities.dispose()
	}
})

test('fix2397 contrast: a ghost entry still takes the zero-parse refusal', async () => {
	const communities = rigWith([container([node('group', { id: '@g.us', subject: 'Ghost' })])])
	await assert.rejects(communities.communityFetchLinkedGroups(GROUP_JID), invalidResponse)
	communities.dispose()
})

test('fix2397: lawful material behind definitive material still lists', async () => {
	const communities = rigWith([
		container([node('group', { id: '120363000000000011', subject: 'Bad' })], { acknowledged: false }),
		container([subEntry({ error: 'not issued' }), node('group', { id: '120363000000000012', subject: 'Good' })])
	])
	const result = await communities.communityFetchLinkedGroups(GROUP_JID)
	assert.deepEqual(result.linkedGroups, [{ id: '120363000000000012@g.us', subject: 'Good' }])
	communities.dispose()
})

test('fix2397 control: a lawful empty container is a genuine empty listing', async () => {
	const communities = rigWith([container([])])
	const result = await communities.communityFetchLinkedGroups(GROUP_JID)
	assert.deepEqual(result.linkedGroups, [])
	assert.equal(result.communityJid, GROUP_JID)
	communities.dispose()
})
