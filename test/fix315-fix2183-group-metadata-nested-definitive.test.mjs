// fix2183 (HB-795 addendum 149): the top-level iq
// judgement never reached the nested <group> node, its
// content array, or the result's content array — metadata
// from a node carrying acknowledged:false or a non-empty
// error was returned and cached as authoritative. The
// refused candidate now falls with the parser's
// invalid-response verdict; a lawful candidate behind it
// still wins. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { GroupsService, parseGroupNode } from '../dist/esm/services/groups.js'

const GROUP_ID = '12345@g.us'

const groupNode = (subject, extra = {}) => ({
	tag: 'group',
	attrs: { id: '12345', subject, size: '1' },
	content: [{ tag: 'participant', attrs: { jid: '628111@s.whatsapp.net' }, content: [] }],
	...extra
})
const iqAnswer = (children) => ({ tag: 'iq', attrs: { type: 'result' }, content: children })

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
	return new GroupsService(port, bus)
}

const invalidResponse = (error) => error.code === 'groups/invalid-response'

test('fix2183: control — lawful group metadata resolves and caches', async () => {
	const service = makeService([iqAnswer([groupNode('SEED')])])
	const metadata = await service.getGroupMetadata(GROUP_ID)
	assert.equal(metadata.subject, 'SEED')
	assert.equal(metadata.participants.length, 1)
	assert.equal((await service.getGroupMetadata(GROUP_ID)).subject, 'SEED', 'the lawful record answers from cache')
})

test('fix2183: contrast — an error-only child refuses iq/error at the iq judgement', async () => {
	const service = makeService([iqAnswer([{ tag: 'error', attrs: { code: '404' }, content: [] }])])
	await assert.rejects(service.getGroupMetadata(GROUP_ID), (error) => error.code === 'iq/error')
})

const refusedAnswers = [
	['group node with a non-empty error', () => iqAnswer([groupNode('SEED', { error: 'refused' })])],
	['group node acknowledged:false', () => iqAnswer([groupNode('SEED', { acknowledged: false })])],
	['group content array with a non-empty error', () => {
		const node = groupNode('SEED')
		node.content.error = 'refused'
		return iqAnswer([node])
	}],
	// fix2508: the result content carrier judges at
	// requireIqResult before the domain parser.
	['result content array with a non-empty error', () => {
		const answer = iqAnswer([groupNode('SEED')])
		answer.content.error = 'refused'
		return answer
	}, 'iq/invalid-response'],
	// The result node's own definitive fields already
	// judge at requireIqResult (fix2167) with its
	// iq/invalid-response verdict.
	['result node acknowledged:false', () => ({ ...iqAnswer([groupNode('SEED')]), acknowledged: false }), 'iq/invalid-response'],
	['participant child acknowledged:false', () => {
		const node = groupNode('SEED')
		node.content[0].acknowledged = false
		return iqAnswer([node])
	}]
]

for (const [label, makeAnswer, code] of refusedAnswers) {
	test(`fix2183: metadata refuses on ${label}`, async () => {
		const service = makeService([makeAnswer(), iqAnswer([groupNode('LAWFUL')])])
		await assert.rejects(service.getGroupMetadata(GROUP_ID), code === undefined ? invalidResponse : (error) => error.code === code)
		assert.equal((await service.getGroupMetadata(GROUP_ID)).subject, 'LAWFUL', 'nothing refused was cached; the next read refetches')
	})
}

test('fix2183: a lawful group candidate behind a refused one still wins', async () => {
	const service = makeService([iqAnswer([groupNode('REFUSED', { error: 'refused' }), groupNode('LAWFUL')])])
	assert.equal((await service.getGroupMetadata(GROUP_ID)).subject, 'LAWFUL')
})

test('fix2183: parseGroupNode itself refuses a definitive node and accepts the lawful twin', () => {
	assert.equal(parseGroupNode(groupNode('SEED')).subject, 'SEED')
	assert.throws(() => parseGroupNode(groupNode('SEED', { acknowledged: false })), invalidResponse)
	assert.throws(() => parseGroupNode(groupNode('SEED', { error: 'refused' })), invalidResponse)
	const emptyError = groupNode('SEED', { error: '' })
	assert.equal(parseGroupNode(emptyError).subject, 'SEED', 'an empty error field states nothing')
})
