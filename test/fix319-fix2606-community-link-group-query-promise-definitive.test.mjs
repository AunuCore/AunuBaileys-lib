// fix2606 (HB-975 addendum 139): a link ack inside a
// query Promise carrying a definitive refusal field was
// read as linked by communityLinkGroup. The shared query
// slot judgement (fix2533, in runQuery) already refuses
// the carrier before adoption on this surface too, with
// the iq/invalid-response verdict a definitive answer
// node takes; the failure-path cache invalidations still
// ride the refusal, as they do for the contrast.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { CommunitiesService } from '../dist/esm/services/communities.js'

const invalidResponse = (err) => err && err.code === 'iq/invalid-response'
const iqAnswer = () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })
const makeService = (wrap) => {
	const emitted = []
	const bus = { on: () => () => {}, emit: (event, payload) => emitted.push({ event, payload }) }
	return { service: new CommunitiesService({ query: () => wrap(iqAnswer()) }, bus), emitted }
}
const carrier = (extra) => (answer) => Object.assign(Promise.resolve(answer), extra)

test('fix2606 control: empty error spellings on the answer Promise still link', async () => {
	for (const extra of [{ acknowledged: true, error: 0, errors: [] }, { error: '' }]) {
		const { service, emitted } = makeService(carrier(extra))
		await service.communityLinkGroup('67890@g.us', '12345@g.us')
		assert.equal(emitted.length, 2, 'both ids were invalidated after the link')
		service.dispose()
	}
})

test('fix2606: a definitive answer Promise refuses instead of linking', async () => {
	for (const extra of [{ error: 'refused' }, { acknowledged: false }, { errors: ['refused'] }]) {
		const { service, emitted } = makeService(carrier(extra))
		await assert.rejects(service.communityLinkGroup('67890@g.us', '12345@g.us'), invalidResponse, JSON.stringify(extra))
		assert.ok(emitted.every(({ event }) => event === 'group-participants.update'), 'only failure invalidations rode the refusal')
		service.dispose()
	}
})

test('fix2606 contrast: a definitive answer node refuses the same way', async () => {
	const { service } = makeService((answer) => Promise.resolve({ ...answer, acknowledged: false }))
	await assert.rejects(service.communityLinkGroup('67890@g.us', '12345@g.us'), invalidResponse)
	service.dispose()
})
