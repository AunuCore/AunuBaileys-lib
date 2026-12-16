// fix321-groups-merge-lru.test.mjs — 3.0.21 regression test (item 8,
// HB-912 addendum 8): mergeGroupUpdate mutated the cached entry in
// place without refreshing its LRU recency, so a just-merged group
// was evicted ahead of untouched older entries and the merge was
// lost. Fully offline; fake ports only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { GroupsService } from '../dist/esm/services/groups.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}
const iqResult = (content) => node('iq', { type: 'result' }, content)

test('HB-912 add. 8: a merged group becomes most-recent and survives the next eviction', async () => {
	const queriesByGroup = new Map()
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: async (queriedNode) => {
			const bare = String(queriedNode.attrs.to).split('@')[0]
			queriesByGroup.set(bare, (queriesByGroup.get(bare) ?? 0) + 1)
			return iqResult([
				node('group', { id: bare, subject: `S-${bare}`, creator: '628111@s.whatsapp.net', creation: '1700000000', size: '1' }, [
					node('participant', { jid: '628111@s.whatsapp.net', type: 'superadmin' })
				])
			])
		}
	}
	const bus = new TypedBus()
	const groups = new GroupsService(port, bus, { metadataCacheSize: 2 })

	await groups.getGroupMetadata('111@g.us')
	await groups.getGroupMetadata('222@g.us')

	// A server groups.update merges a new subject into 111 — the
	// newest activity on that entry. (No read of 111 here: a
	// cache-hit read would refresh recency itself and mask the
	// merge's own LRU duty.)
	bus.emit('groups.update', { groups: [{ id: '111@g.us', subject: 'A2' }] })

	// Inserting a third group evicts the least recent entry: 222,
	// not the just-merged 111.
	await groups.getGroupMetadata('333@g.us')

	const after = await groups.getGroupMetadata('111@g.us')
	assert.equal(after.subject, 'A2', 'the merged entry survived eviction with its merge intact')
	assert.equal(queriesByGroup.get('111'), 1, '111 was served from cache, not refetched')

	await groups.getGroupMetadata('222@g.us')
	assert.equal(queriesByGroup.get('222'), 2, 'the untouched 222 was the evicted entry')
	groups.dispose()
})
