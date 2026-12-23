// fix311-1823 — HB-795 addendum 132: the linked-groups cap
// break ran before an entry was read, so a rich duplicate
// behind a full listing never completed the sparse first
// copy. The cap now stops only new ids; duplicates still
// complete under the examined budget. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'

const COMMUNITY = '120363000000000001@g.us'
const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) built.content = content
	return built
}

test('fix1823: a rich duplicate behind the cap completes the sparse first entry', async () => {
	const sparseId = '120363000000001000'
	const groups = [node('group', { id: sparseId })]
	for (let i = 1; i < 2048; i += 1) {
		groups.push(node('group', { id: `12036300000000${2000 + i}`, subject: `G${i}` }))
	}

	groups.push(node('group', { id: sparseId, subject: 'Halo', size: '7' }))
	let queries = 0
	const port = {
		async query() {
			queries += 1
			if (queries === 1) {
				return node('iq', { type: 'result' }, [
					node('group', { id: COMMUNITY.split('@')[0], subject: 'C', size: '0' }, [node('parent')])
				])
			}

			return node('iq', { type: 'result' }, [node('sub_groups', {}, groups)])
		},
		sendNode() {},
		onNode() { return () => {} },
		state() { return 'registered' },
		creds() { return undefined }
	}
	const communities = new CommunitiesService(port, new TypedBus())
	communities.start()
	const result = await communities.communityFetchLinkedGroups(COMMUNITY)
	assert.equal(result.linkedGroups.length, 2048, 'the listing stays at the cap')
	const sparse = result.linkedGroups.find((entry) => entry.id === `${sparseId}@g.us`)
	assert.equal(sparse?.subject, 'Halo', 'the duplicate completed the subject')
	assert.equal(sparse?.size, 7, 'the duplicate completed the size')
	communities.dispose()
})
