// fix325-g1-participating-bulk-eviction.test.mjs — batch 3.0.25 G1
// item 106 (HB-795 addendum 54): fetchAllParticipating never evicted groups absent from a complete bulk answer — the return said {} while the cache kept serving the stale group
// Trials fail without the fix; controls pin healthy input.


import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'

import { GroupsService } from '../dist/esm/services/groups.js'

const GROUP = '120363000000000111@g.us'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const groupNode = (subject) =>
	node('group', { id: '120363000000000111', subject, size: '1' }, [node('participant', { jid: '628111@s.whatsapp.net' })])

const makeService = (bulkChildren) => {
	let metadataQueries = 0
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: async (stanza) => {
			const child = stanza.content?.[0]
			if (child?.tag === 'participating') {
				return node('iq', { type: 'result' }, [node('groups', {}, bulkChildren)])
			}

			metadataQueries += 1
			return node('iq', { type: 'result' }, [groupNode('Cached Subject')])
		}
	}
	const groups = new GroupsService(port, new TypedBus())
	return { groups, metadataQueries: () => metadataQueries }
}

test('item 106: a complete empty bulk evicts the absent cached group', async () => {
	const { groups, metadataQueries } = makeService([])
	const first = await groups.getGroupMetadata(GROUP)
	assert.equal(first.subject, 'Cached Subject')
	assert.equal(metadataQueries(), 1)
	const bulk = await groups.fetchAllParticipating()
	assert.deepEqual(Object.keys(bulk), [])
	const after = await groups.getGroupMetadata(GROUP)
	assert.equal(after.subject, 'Cached Subject')
	assert.equal(metadataQueries(), 2, 'the evicted entry refetches instead of serving the stale cache')
	groups.dispose()
})

test('item 106 control: a bulk naming the group refreshes and keeps the cache', async () => {
	const { groups, metadataQueries } = makeService([groupNode('Bulk Subject')])
	await groups.getGroupMetadata(GROUP)
	assert.equal(metadataQueries(), 1)
	const bulk = await groups.fetchAllParticipating()
	assert.equal(bulk[GROUP].subject, 'Bulk Subject')
	const after = await groups.getGroupMetadata(GROUP)
	assert.equal(after.subject, 'Bulk Subject')
	assert.equal(metadataQueries(), 1, 'the refreshed entry serves from cache')
	groups.dispose()
})

test('item 106: a truncated bulk evicts nothing', async () => {
	const junk = Array.from({ length: 16_400 }, () => node('junk', {}))
	const { groups, metadataQueries } = makeService(junk)
	await groups.getGroupMetadata(GROUP)
	assert.equal(metadataQueries(), 1)
	await groups.fetchAllParticipating()
	const after = await groups.getGroupMetadata(GROUP)
	assert.equal(after.subject, 'Cached Subject')
	assert.equal(metadataQueries(), 1, 'a scan cut short by its budget proves no absence')
	groups.dispose()
})
