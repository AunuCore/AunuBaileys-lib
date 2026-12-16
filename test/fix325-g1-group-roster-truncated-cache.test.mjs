// fix325-g1-group-roster-truncated-cache.test.mjs — batch 3.0.25 G1
// item 138 (HB-897 addendum 8): a roster truncated by the examined budget was cached as complete — a junk prefix ahead of the participants poisoned the metadata cache
// Trials fail without the fix; controls pin healthy input.


import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'

import { GroupsService } from '../dist/esm/services/groups.js'

const GROUP = '120363000000000111@g.us'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

const junkPrefixGroup = (attrs) => {
	const junk = Array.from({ length: 8193 }, () => node('junk', {}))
	return node('group', { id: '120363000000000111', subject: 'Grup', ...attrs }, [...junk, node('participant', { jid: '628111@s.whatsapp.net' })])
}
const wholeGroup = () =>
	node('group', { id: '120363000000000111', subject: 'Grup', size: '1' }, [node('participant', { jid: '628111@s.whatsapp.net' })])

const makeService = (groupForQuery) => {
	let metadataQueries = 0
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: async (stanza) => {
			const child = stanza.content?.[0]
			if (child?.tag === 'participating') {
				return node('iq', { type: 'result' }, [node('groups', {}, [groupForQuery()])])
			}

			metadataQueries += 1
			return node('iq', { type: 'result' }, [groupForQuery()])
		}
	}
	const groups = new GroupsService(port, new TypedBus())
	return { groups, metadataQueries: () => metadataQueries }
}

test('item 138: an examined-truncated roster is not cached by the single fetch', async () => {
	let truncated = true
	const { groups, metadataQueries } = makeService(() => (truncated ? junkPrefixGroup({}) : wholeGroup()))
	const first = await groups.getGroupMetadata(GROUP)
	assert.equal(first.participants.length, 0, 'the junk prefix spent the walk before the participant')
	truncated = false
	const second = await groups.getGroupMetadata(GROUP)
	assert.equal(metadataQueries(), 2, 'the truncated record was not cached — the next read refetches')
	assert.equal(second.participants.length, 1)
	groups.dispose()
})

test('item 138: a lying size does not rescue the truncated roster into the cache', async () => {
	let truncated = true
	const { groups, metadataQueries } = makeService(() => (truncated ? junkPrefixGroup({ size: '3' }) : wholeGroup()))
	await groups.getGroupMetadata(GROUP)
	truncated = false
	await groups.getGroupMetadata(GROUP)
	assert.equal(metadataQueries(), 2)
	groups.dispose()
})

test('item 138: the bulk path refuses the truncated roster too', async () => {
	let truncated = true
	const { groups, metadataQueries } = makeService(() => (truncated ? junkPrefixGroup({}) : wholeGroup()))
	await groups.fetchAllParticipating()
	truncated = false
	const after = await groups.getGroupMetadata(GROUP)
	assert.equal(metadataQueries(), 1, 'the bulk-truncated record was not cached')
	assert.equal(after.participants.length, 1)
	groups.dispose()
})

test('item 138 control: a whole roster caches and serves without a second query', async () => {
	const { groups, metadataQueries } = makeService(() => wholeGroup())
	await groups.getGroupMetadata(GROUP)
	const second = await groups.getGroupMetadata(GROUP)
	assert.equal(second.participants.length, 1)
	assert.equal(metadataQueries(), 1)
	groups.dispose()
})
