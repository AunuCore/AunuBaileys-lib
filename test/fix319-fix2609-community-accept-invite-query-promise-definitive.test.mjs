// fix2609 (HB-975 addendum 142): a lawful joined jid
// inside a query Promise carrying a definitive refusal
// field was returned by communityAcceptInvite. The
// shared query slot judgement (fix2533, in runQuery)
// already refuses the carrier before adoption on this
// surface too, with the iq/invalid-response verdict a
// definitive answer node takes. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { CommunitiesService } from '../dist/esm/services/communities.js'

const invalidResponse = (err) => err && err.code === 'iq/invalid-response'
const iqAnswer = () => ({ tag: 'iq', attrs: { type: 'result' }, content: [{ tag: 'community', attrs: { jid: '12345@g.us' }, content: [] }] })
const makeService = (wrap) => {
	const bus = { on: () => () => {}, emit: () => {} }
	return new CommunitiesService({ query: () => wrap(iqAnswer()) }, bus)
}
const carrier = (extra) => (answer) => Object.assign(Promise.resolve(answer), extra)

test('fix2609 control: empty error spellings on the answer Promise still join', async () => {
	for (const extra of [{ acknowledged: true, error: 0, errors: [] }, { error: '' }]) {
		const service = makeService(carrier(extra))
		assert.equal(await service.communityAcceptInvite('AbC123'), '12345@g.us')
		service.dispose()
	}
})

test('fix2609: a definitive answer Promise refuses instead of joining', async () => {
	for (const extra of [{ error: 'refused' }, { acknowledged: false }, { errors: ['refused'] }]) {
		const service = makeService(carrier(extra))
		await assert.rejects(service.communityAcceptInvite('AbC123'), invalidResponse, JSON.stringify(extra))
		service.dispose()
	}
})

test('fix2609 contrast: a definitive answer node refuses the same way', async () => {
	const service = makeService((answer) => Promise.resolve({ ...answer, acknowledged: false }))
	await assert.rejects(service.communityAcceptInvite('AbC123'), invalidResponse)
	service.dispose()
})
