// fix2533 (HB-975 addendum 129): a lawful group metadata
// node inside a query Promise carrying a definitive refusal
// field was accepted and cached — the node was judged
// (fix2167), the Promise carrying it was not. The query
// slot now judges the answer Promise before adopting it, so
// the refusal takes the iq/invalid-response verdict a
// definitive node takes and nothing is cached. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { GroupsService } from '../dist/esm/services/groups.js'

const GROUP_ID = '12345@g.us'
const invalidResponse = (err) => err && err.code === 'iq/invalid-response'
const groupNode = (subject) => ({
	tag: 'group',
	attrs: { id: '12345', subject, size: '1' },
	content: [{ tag: 'participant', attrs: { jid: '628111@s.whatsapp.net' }, content: [] }]
})
const iqAnswer = (subject) => ({ tag: 'iq', attrs: { type: 'result' }, content: [groupNode(subject)] })
const bus = () => ({ on: () => () => {}, emit: () => {} })

test('fix2533 control: a lawful answer Promise with empty error spellings resolves and caches', async () => {
	let queries = 0
	const service = new GroupsService({
		query: () => {
			queries += 1
			const answer = Promise.resolve(iqAnswer('SEED'))
			answer.error = 0
			answer.errors = []
			return answer
		}
	}, bus())
	assert.equal((await service.getGroupMetadata(GROUP_ID)).subject, 'SEED')
	assert.equal((await service.getGroupMetadata(GROUP_ID)).subject, 'SEED')
	assert.equal(queries, 1, 'the lawful record answers from cache')
	service.dispose()
})

test('fix2533: a definitive answer Promise refuses and caches nothing', async () => {
	for (const extra of [{ error: 'refused' }, { acknowledged: false }, { errors: ['refused'] }]) {
		let queries = 0
		const service = new GroupsService({
			query: () => {
				queries += 1
				if (queries === 1) {
					return Object.assign(Promise.resolve(iqAnswer('REFUSED')), extra)
				}

				return Promise.resolve(iqAnswer('LAWFUL'))
			}
		}, bus())
		await assert.rejects(service.getGroupMetadata(GROUP_ID), invalidResponse, JSON.stringify(extra))
		assert.equal((await service.getGroupMetadata(GROUP_ID)).subject, 'LAWFUL', 'nothing refused was cached; the next read refetches')
		service.dispose()
	}
})

test('fix2533 contrast: a definitive answer node refuses the same way', async () => {
	const service = new GroupsService({
		query: async () => ({ ...iqAnswer('REFUSED'), acknowledged: false })
	}, bus())
	await assert.rejects(service.getGroupMetadata(GROUP_ID), invalidResponse)
	service.dispose()
})
