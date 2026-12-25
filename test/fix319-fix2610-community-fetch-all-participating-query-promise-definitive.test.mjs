// fix2610 (HB-975 addendum 143): a lawful participating
// listing inside a query Promise carrying a definitive
// refusal field was accepted by
// communityFetchAllParticipating. The shared query slot
// judgement (fix2533, in runQuery) already refuses the
// carrier before adoption on this surface too, with the
// iq/invalid-response verdict a definitive answer node
// takes, and nothing from the refused listing is
// emitted. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { CommunitiesService } from '../dist/esm/services/communities.js'

const invalidResponse = (err) => err && err.code === 'iq/invalid-response'
const iqAnswer = (subject) => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'communities', attrs: {}, content: [{ tag: 'community', attrs: { id: '12345', subject }, content: [] }] }]
})
const makeService = (wrap) => {
	const emitted = []
	const bus = { on: () => () => {}, emit: (event, payload) => emitted.push({ event, payload }) }
	return { service: new CommunitiesService({ query: () => wrap(iqAnswer(wrap.subject)) }, bus), emitted }
}
const carrier = (extra, subject) => Object.assign((answer) => Object.assign(Promise.resolve(answer), extra), { subject })

test('fix2610 control: empty error spellings on the answer Promise still list', async () => {
	for (const extra of [{ acknowledged: true, error: 0, errors: [] }, { error: '' }]) {
		const { service } = makeService(carrier(extra, 'SEED'))
		const result = await service.communityFetchAllParticipating()
		assert.deepEqual(Object.keys(result), ['12345@g.us'])
		assert.equal(result['12345@g.us'].subject, 'SEED')
		service.dispose()
	}
})

test('fix2610: a definitive answer Promise refuses and emits no listing', async () => {
	for (const extra of [{ error: 'refused' }, { acknowledged: false }, { errors: ['refused'] }]) {
		const { service, emitted } = makeService(carrier(extra, 'REFUSED'))
		await assert.rejects(service.communityFetchAllParticipating(), invalidResponse, JSON.stringify(extra))
		assert.ok(!JSON.stringify(emitted).includes('REFUSED'), 'no refused listing was emitted')
		service.dispose()
	}
})

test('fix2610 contrast: a definitive answer node refuses the same way', async () => {
	const { service, emitted } = makeService(Object.assign((answer) => Promise.resolve({ ...answer, acknowledged: false }), { subject: 'REFUSED' }))
	await assert.rejects(service.communityFetchAllParticipating(), invalidResponse)
	assert.ok(!JSON.stringify(emitted).includes('REFUSED'))
	service.dispose()
})
