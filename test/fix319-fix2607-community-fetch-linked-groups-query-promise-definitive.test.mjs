// fix2607 (HB-975 addendum 140): a lawful sub_groups
// listing inside a query Promise carrying a definitive
// refusal field was accepted by
// communityFetchLinkedGroups. The shared query slot
// judgement (fix2533, in runQuery) already refuses the
// carrier before adoption on this surface too, with the
// iq/invalid-response verdict a definitive answer node
// takes. Only the sub_groups answer carries the field;
// the metadata read ahead of it stays lawful.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { CommunitiesService } from '../dist/esm/services/communities.js'

const invalidResponse = (err) => err && err.code === 'iq/invalid-response'
const metadataAnswer = () => ({ tag: 'iq', attrs: { type: 'result' }, content: [{ tag: 'group', attrs: { id: '12345', subject: 'SEED' }, content: [] }] })
const linkedAnswer = () => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'sub_groups', attrs: {}, content: [{ tag: 'group', attrs: { id: '67890', subject: 'LINKED' }, content: [] }] }]
})
const makeService = (wrap) => {
	const bus = { on: () => () => {}, emit: () => {} }
	const query = (sent) => (sent.content[0].tag === 'query' ? Promise.resolve(metadataAnswer()) : wrap(linkedAnswer()))
	return new CommunitiesService({ query }, bus)
}
const carrier = (extra) => (answer) => Object.assign(Promise.resolve(answer), extra)

test('fix2607 control: empty error spellings on the sub_groups Promise still list', async () => {
	for (const extra of [{ acknowledged: true, error: 0, errors: [] }, { error: '' }]) {
		const service = makeService(carrier(extra))
		const result = await service.communityFetchLinkedGroups('12345@g.us')
		assert.equal(result.linkedGroups.length, 1)
		assert.equal(result.linkedGroups[0].subject, 'LINKED')
		service.dispose()
	}
})

test('fix2607: a definitive sub_groups Promise refuses instead of listing', async () => {
	for (const extra of [{ error: 'refused' }, { acknowledged: false }, { errors: ['refused'] }]) {
		const service = makeService(carrier(extra))
		await assert.rejects(service.communityFetchLinkedGroups('12345@g.us'), invalidResponse, JSON.stringify(extra))
		service.dispose()
	}
})

test('fix2607 contrast: a definitive sub_groups answer node refuses the same way', async () => {
	const service = makeService((answer) => Promise.resolve({ ...answer, acknowledged: false }))
	await assert.rejects(service.communityFetchLinkedGroups('12345@g.us'), invalidResponse)
	service.dispose()
})
