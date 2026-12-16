// fix326-b5-merge-attribution-requires-statement.test.mjs — batch 3.0.26 B5
// item 24 (HB-1078 addendum 2): the cache merge attached
// attribution to an unstated subject ('') and to an absent
// description body — ghost authors the parser never publishes.
// Trials fail without the fix; controls pin attribution onto
// stated subjects and bodies.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { GroupsService } from '../dist/esm/services/groups.js'

const GROUP = '120363000000000111@g.us'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

const makeGroups = (groupChildren = [], attrs = {}) => {
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: async () =>
			node('iq', { type: 'result' }, [
				node('group', { id: '120363000000000111', creation: '1700000000', size: '1', ...attrs }, [
					node('participant', { jid: '111@s.whatsapp.net', type: 'superadmin' }),
					...groupChildren
				])
			])
	}
	const bus = new TypedBus()
	const groups = new GroupsService(port, bus)
	return { groups, bus }
}

test('item 24: attribution-only merge onto an unstated subject publishes no author', async () => {
	const { groups, bus } = makeGroups()
	const fetched = await groups.getGroupMetadata(GROUP)
	assert.equal(fetched.subject, '')
	bus.emit('groups.update', {
		groups: [{ id: GROUP, subjectAuthor: '628111@s.whatsapp.net', subjectSetAt: 1_700_000_000 }]
	})
	const merged = await groups.getGroupMetadata(GROUP)
	assert.equal(merged.subject, '')
	assert.equal(merged.subjectAuthor, undefined, 'no author attaches to a subject that was never stated')
	assert.equal(merged.subjectSetAt, undefined, 'no stamp attaches either')
	groups.dispose()
})

test('item 24: description attribution merge onto an absent body publishes no author', async () => {
	const { groups, bus } = makeGroups([], { subject: 'Grup' })
	const fetched = await groups.getGroupMetadata(GROUP)
	assert.equal(fetched.description, undefined)
	bus.emit('groups.update', {
		groups: [{ id: GROUP, descriptionAuthor: '628111@s.whatsapp.net', descriptionSetAt: 1_700_000_000 }]
	})
	const merged = await groups.getGroupMetadata(GROUP)
	assert.equal(merged.description, undefined)
	assert.equal(merged.descriptionAuthor, undefined, 'no author attaches to a body that does not stand')
	assert.equal(merged.descriptionSetAt, undefined)
	groups.dispose()
})

test('item 24 control: attribution merges onto a stated subject and body', async () => {
	const { groups, bus } = makeGroups(
		[node('description', { id: 'd1' }, [node('body', {}, 'Deskripsi')])],
		{ subject: 'Grup' }
	)
	await groups.getGroupMetadata(GROUP)
	bus.emit('groups.update', {
		groups: [
			{
				id: GROUP,
				subjectAuthor: '628111@s.whatsapp.net',
				subjectSetAt: 1_700_000_000,
				descriptionAuthor: '628222@s.whatsapp.net',
				descriptionSetAt: 1_700_000_100
			}
		]
	})
	const merged = await groups.getGroupMetadata(GROUP)
	assert.equal(merged.subjectAuthor, '628111@s.whatsapp.net', 'the stated subject takes its author')
	assert.equal(merged.subjectSetAt, 1_700_000_000)
	assert.equal(merged.descriptionAuthor, '628222@s.whatsapp.net', 'the stated body takes its author')
	assert.equal(merged.descriptionSetAt, 1_700_000_100)
	groups.dispose()
})

test('item 24 control: a newly stated subject still pairs with the attribution beside it', async () => {
	const { groups, bus } = makeGroups()
	await groups.getGroupMetadata(GROUP)
	bus.emit('groups.update', {
		groups: [{ id: GROUP, subject: 'Nyata', subjectAuthor: '628111@s.whatsapp.net', subjectSetAt: 1_700_000_000 }]
	})
	const merged = await groups.getGroupMetadata(GROUP)
	assert.equal(merged.subject, 'Nyata')
	assert.equal(merged.subjectAuthor, '628111@s.whatsapp.net')
	assert.equal(merged.subjectSetAt, 1_700_000_000)
	groups.dispose()
})
