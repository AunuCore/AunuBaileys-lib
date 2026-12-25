// fix2608 (HB-975 addendum 141): a leave ack inside a
// query Promise carrying a definitive refusal field was
// read as having left by communityLeave. The shared
// query slot judgement (fix2533, in runQuery) already
// refuses the carrier before adoption on this surface
// too, with the iq/invalid-response verdict a definitive
// answer node takes, and no remove is announced for a
// departure the carrier refused. Fully offline.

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

test('fix2608 control: empty error spellings on the answer Promise still leave', async () => {
	for (const extra of [{ acknowledged: true, error: 0, errors: [] }, { error: '' }]) {
		const { service, emitted } = makeService(carrier(extra))
		await service.communityLeave('12345@g.us')
		assert.ok(emitted.some(({ payload }) => payload.action === 'remove'), 'the departure was announced')
		service.dispose()
	}
})

test('fix2608: a definitive answer Promise refuses and announces no remove', async () => {
	for (const extra of [{ error: 'refused' }, { acknowledged: false }, { errors: ['refused'] }]) {
		const { service, emitted } = makeService(carrier(extra))
		await assert.rejects(service.communityLeave('12345@g.us'), invalidResponse, JSON.stringify(extra))
		assert.ok(!emitted.some(({ payload }) => payload.action === 'remove'), 'no remove rode the refusal')
		service.dispose()
	}
})

test('fix2608 contrast: a definitive answer node refuses the same way', async () => {
	const { service, emitted } = makeService((answer) => Promise.resolve({ ...answer, acknowledged: false }))
	await assert.rejects(service.communityLeave('12345@g.us'), invalidResponse)
	assert.ok(!emitted.some(({ payload }) => payload.action === 'remove'))
	service.dispose()
})
