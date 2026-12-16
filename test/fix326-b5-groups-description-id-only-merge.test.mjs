// fix326-b5-groups-description-id-only-merge.test.mjs — batch 3.0.26 B5
// item 91 (HB-912 addendum 12): a descriptionId-only merge
// replaced the cached id while keeping the old body — a
// body/id pair the server never stated. Trials fail without
// the fix; controls pin the paired body+id merge.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { GroupsService } from '../dist/esm/services/groups.js'

const GROUP = '120363000000000111@g.us'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

const makeGroups = () => {
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: async () =>
			node('iq', { type: 'result' }, [
				node('group', { id: '120363000000000111', subject: 'Grup', creation: '1700000000', size: '1' }, [
					node('description', { id: 'desc-old', participant: '628111@s.whatsapp.net', t: '1700000100' }, [node('body', {}, 'old body')]),
					node('participant', { jid: '111@s.whatsapp.net', type: 'superadmin' })
				])
			])
	}
	const bus = new TypedBus()
	const groups = new GroupsService(port, bus)
	return { groups, bus }
}

test('item 91: an id-only merge clears the body it does not state', async () => {
	const { groups, bus } = makeGroups()
	const fetched = await groups.getGroupMetadata(GROUP)
	assert.equal(fetched.description, 'old body')
	assert.equal(fetched.descriptionId, 'desc-old')
	bus.emit('groups.update', { groups: [{ id: GROUP, descriptionId: 'desc-new' }] })
	const merged = await groups.getGroupMetadata(GROUP)
	assert.equal(merged.descriptionId, 'desc-new')
	assert.equal(merged.description, undefined, 'the old body does not pair with the new id')
	assert.equal(merged.descriptionAuthor, undefined, 'the old body attribution goes with it')
	assert.equal(merged.descriptionSetAt, undefined)
	groups.dispose()
})

test('item 91 control: a paired body and id merge together', async () => {
	const { groups, bus } = makeGroups()
	await groups.getGroupMetadata(GROUP)
	bus.emit('groups.update', { groups: [{ id: GROUP, description: 'new body', descriptionId: 'desc-new2' }] })
	const merged = await groups.getGroupMetadata(GROUP)
	assert.equal(merged.description, 'new body')
	assert.equal(merged.descriptionId, 'desc-new2')
	groups.dispose()
})
