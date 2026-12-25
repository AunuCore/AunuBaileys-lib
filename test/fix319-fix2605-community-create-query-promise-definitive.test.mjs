// fix2605 (HB-975 addendum 138): a lawful community node
// inside a query Promise carrying a definitive refusal
// field was accepted by communityCreate. The shared query
// slot judgement (fix2533, in runQuery) already refuses
// the carrier before adoption on this surface too, with
// the iq/invalid-response verdict a definitive answer
// node takes; this pins that verdict and the empty error
// spellings that stay lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { CommunitiesService } from '../dist/esm/services/communities.js'

const invalidResponse = (err) => err && err.code === 'iq/invalid-response'
const iqAnswer = (subject) => ({ tag: 'iq', attrs: { type: 'result' }, content: [{ tag: 'group', attrs: { id: '12345', subject }, content: [] }] })
const makeService = (wrap) => {
	const emitted = []
	const bus = { on: () => () => {}, emit: (event, payload) => emitted.push({ event, payload }) }
	return { service: new CommunitiesService({ query: () => wrap(iqAnswer(wrap.subject)) }, bus), emitted }
}
const carrier = (extra, subject) => Object.assign((answer) => Object.assign(Promise.resolve(answer), extra), { subject })

test('fix2605 control: empty error spellings on the answer Promise still create', async () => {
	for (const extra of [{ acknowledged: true, error: 0, errors: [] }, { error: '' }]) {
		const { service, emitted } = makeService(carrier(extra, 'SEED'))
		assert.equal((await service.communityCreate('SEED')).subject, 'SEED')
		assert.equal(emitted.length, 1, 'the lawful create was emitted')
		service.dispose()
	}
})

test('fix2605: a definitive answer Promise refuses and emits nothing', async () => {
	for (const extra of [{ error: 'refused' }, { acknowledged: false }, { errors: ['refused'] }]) {
		const { service, emitted } = makeService(carrier(extra, 'REFUSED'))
		await assert.rejects(service.communityCreate('SEED'), invalidResponse, JSON.stringify(extra))
		assert.equal(emitted.length, 0, 'no refused create was emitted')
		service.dispose()
	}
})

test('fix2605 contrast: a definitive answer node refuses the same way', async () => {
	const { service, emitted } = makeService(Object.assign((answer) => Promise.resolve({ ...answer, acknowledged: false }), { subject: 'REFUSED' }))
	await assert.rejects(service.communityCreate('SEED'), invalidResponse)
	assert.equal(emitted.length, 0)
	service.dispose()
})
