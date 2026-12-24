// fix2230 (HB-795 addendum 153): the community parser
// never judged definitive fields — a community node, its
// content array, a participant child, or the result
// carrying acknowledged:false or a non-empty error beside
// lawful material still minted metadata and roster. Every
// level now takes the communities/invalid-response
// verdict (the group parser's fix2183 judgement,
// mirrored); a lawful candidate behind a refused one
// still wins. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { CommunitiesService, parseCommunityNode } from '../dist/esm/services/communities.js'

const COMMUNITY_ID = '120363000000000001@g.us'

const communityNode = (subject, extra = {}) => ({
	tag: 'community',
	attrs: { id: '120363000000000001', subject, size: '1' },
	content: [{ tag: 'participant', attrs: { jid: '628111@s.whatsapp.net' }, content: [] }],
	...extra
})
const iqAnswer = (children) => ({ tag: 'iq', attrs: { type: 'result' }, content: children })

const invalidResponse = (error) => error.code === 'communities/invalid-response'

test('fix2230: control — a lawful community node parses id, subject and roster', () => {
	const metadata = parseCommunityNode(communityNode('SEED'))
	assert.equal(metadata.id, COMMUNITY_ID)
	assert.equal(metadata.subject, 'SEED')
	assert.equal(metadata.participants.length, 1)
})

test('fix2230: contrast — an error-only node refuses invalid-response', () => {
	assert.throws(() => parseCommunityNode({ tag: 'error', attrs: { code: '404' }, content: [] }), invalidResponse)
})

const refusedNodes = [
	['community node with a non-empty error', () => communityNode('SEED', { error: 'refused' })],
	['community node acknowledged:false', () => communityNode('SEED', { acknowledged: false })],
	['community content array with a non-empty error', () => {
		const node = communityNode('SEED')
		node.content.error = 'refused'
		return node
	}],
	['participant child acknowledged:false', () => {
		const node = communityNode('SEED')
		node.content[0].acknowledged = false
		return node
	}],
	['participant child with a non-empty error', () => {
		const node = communityNode('SEED')
		node.content[0].error = 'refused'
		return node
	}]
]

for (const [label, makeNode] of refusedNodes) {
	test(`fix2230: parse refuses on ${label}`, () => {
		assert.throws(() => parseCommunityNode(makeNode()), invalidResponse)
	})
}

const makeService = (answers) => {
	const port = {
		query: async () => {
			if (answers.length === 0) {
				throw new Error('unexpected query')
			}

			return answers.shift()
		}
	}
	const bus = { on: () => () => {}, emit: () => {} }
	return new CommunitiesService(port, bus)
}

test('fix2230: communityMetadata refuses a result content array carrying a definitive refusal', async () => {
	const answer = iqAnswer([communityNode('SEED')])
	answer.content.error = 'refused'
	const service = makeService([answer])
	await assert.rejects(service.communityMetadata(COMMUNITY_ID), (error) => error.code === 'iq/invalid-response') // fix2508: content carrier judges at requireIqResult
})

test('fix2230: a lawful community candidate behind a refused one still wins', async () => {
	const service = makeService([iqAnswer([communityNode('REFUSED', { error: 'refused' }), communityNode('LAWFUL')])])
	assert.equal((await service.communityMetadata(COMMUNITY_ID)).subject, 'LAWFUL')
})

test('fix2230: control — communityMetadata resolves the lawful answer', async () => {
	const service = makeService([iqAnswer([communityNode('SEED')])])
	const metadata = await service.communityMetadata(COMMUNITY_ID)
	assert.equal(metadata.subject, 'SEED')
	assert.equal(metadata.participants.length, 1)
})
