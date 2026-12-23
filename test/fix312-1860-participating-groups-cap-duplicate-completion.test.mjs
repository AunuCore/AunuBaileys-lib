// fix1860 (HB-795 addendum 136): the participating-groups
// cap broke the scan at 2048 parsed groups before an entry
// was read, so a rich duplicate behind a full listing never
// completed the sparse first copy. The cap now stops only
// new ids; duplicates complete under the examined budget.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { GroupsService } from '../dist/esm/services/groups.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) built.content = content
	return built
}

test('fix1860: a rich duplicate behind the cap completes the sparse group', async () => {
	const sparseId = '120363000000001000'
	const groups = [node('group', { id: sparseId })]
	for (let i = 1; i < 2048; i += 1) {
		groups.push(node('group', { id: `12036300000000${2000 + i}`, subject: `G${i}` }))
	}

	groups.push(node('group', { id: sparseId, subject: 'Halo', creator: '628111@s.whatsapp.net' }))
	const port = {
		async query() {
			return node('iq', { type: 'result' }, [node('groups', {}, groups)])
		},
		sendNode() {},
		onNode() {
			return () => {}
		},
		state() {
			return 'registered'
		},
		creds() {
			return undefined
		}
	}
	const service = new GroupsService(port, new TypedBus())
	service.start()
	const data = await service.fetchAllParticipating()
	assert.equal(Object.keys(data).length, 2048, 'the listing stays at the cap')
	const sparse = data[`${sparseId}@g.us`]
	assert.equal(sparse?.subject, 'Halo', 'the duplicate completed the subject')
	assert.equal(sparse?.owner, '628111@s.whatsapp.net', 'the duplicate completed the owner')
	service.dispose()
})
