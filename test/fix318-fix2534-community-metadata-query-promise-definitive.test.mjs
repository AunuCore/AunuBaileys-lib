// fix2534 (HB-975 addendum 130): a lawful community
// metadata node inside a query Promise carrying a
// definitive refusal field was accepted and emitted — the
// node was judged, the Promise carrying it was not. The
// query slot judgement (fix2533) now refuses it on this
// surface too, with the iq/invalid-response verdict a
// definitive node takes and no metadata emitted. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { CommunitiesService } from '../dist/esm/services/communities.js'

const COMMUNITY_ID = '12345@g.us'
const invalidResponse = (err) => err && err.code === 'iq/invalid-response'
const communityNode = (subject) => ({ tag: 'community', attrs: { id: '12345', subject }, content: [] })
const iqAnswer = (subject) => ({ tag: 'iq', attrs: { type: 'result' }, content: [communityNode(subject)] })
const makeService = (query) => {
	const emitted = []
	const bus = { on: () => () => {}, emit: (event, payload) => emitted.push({ event, payload }) }
	return { service: new CommunitiesService({ query }, bus), emitted }
}

test('fix2534 control: a lawful answer Promise with empty error spellings resolves and emits', async () => {
	const { service, emitted } = makeService(() => {
		const answer = Promise.resolve(iqAnswer('SEED'))
		answer.error = 0
		answer.errors = []
		return answer
	})
	assert.equal((await service.communityMetadata(COMMUNITY_ID)).subject, 'SEED')
	assert.ok(emitted.length >= 1, 'the lawful metadata was emitted')
	service.dispose()
})

test('fix2534: a definitive answer Promise refuses and emits no metadata', async () => {
	for (const extra of [{ error: 'refused' }, { acknowledged: false }, { errors: ['refused'] }]) {
		const { service, emitted } = makeService(() => Object.assign(Promise.resolve(iqAnswer('REFUSED')), extra))
		await assert.rejects(service.communityMetadata(COMMUNITY_ID), invalidResponse, JSON.stringify(extra))
		assert.ok(!JSON.stringify(emitted).includes('REFUSED'), 'no refused metadata was emitted')
		service.dispose()
	}
})

test('fix2534 contrast: a definitive answer node refuses the same way', async () => {
	const { service } = makeService(async () => ({ ...iqAnswer('REFUSED'), acknowledged: false }))
	await assert.rejects(service.communityMetadata(COMMUNITY_ID), invalidResponse)
	service.dispose()
})
