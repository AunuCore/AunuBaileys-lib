// fix331-1558 — HB-897 addendum 16: a budget stop behind
// a provably complete roster marked the record complete
// even when stated fields (announcement, member_add_mode)
// sat behind the junk prefix unread — the defaults were
// published and cached as the group's settings. The
// budget stop now continues as a bounded field-only
// scan, so stated fields settle before completeness is
// judged.

import assert from 'node:assert/strict'
import test from 'node:test'

import { GroupsService } from '../dist/esm/services/groups.js'

const GROUP = '120363000000000000@g.us'

const groupNode = (withJunk, junkCount = 9000) => {
	const content = [{ tag: 'participant', attrs: { jid: '628111@s.whatsapp.net', type: 'superadmin' }, content: [] }]
	if (withJunk) {
		for (let i = 0; i < junkCount; i += 1) content.push({ tag: 'junk', attrs: {}, content: [] })
	}

	content.push({ tag: 'announcement', attrs: {}, content: [] })
	content.push({ tag: 'member_add_mode', attrs: {}, content: 'all_member_add' })
	return { tag: 'group', attrs: { id: GROUP, size: '1', subject: 'G' }, content }
}

const makeService = (nodeForQuery) => {
	let queries = 0
	const port = {
		query: async () => {
			queries += 1
			return { tag: 'iq', attrs: { type: 'result' }, content: [nodeForQuery()] }
		}
	}
	return { svc: new GroupsService(port), queries: () => queries }
}

test('fix1558: fields behind a junk prefix settle instead of caching defaults', async () => {
	const { svc, queries } = makeService(() => groupNode(true))
	const first = await svc.getGroupMetadata(GROUP)
	assert.equal(first.announce, true, 'the stated announcement is read past the junk prefix')
	assert.equal(first.memberAddMode, 'all_member', 'the stated member_add_mode is read past the junk prefix')
	assert.equal(first.participants.length, 1)
	const second = await svc.getGroupMetadata(GROUP)
	assert.equal(second.announce, true)
	assert.equal(queries(), 1, 'the settled record caches')
})

test('fix1558: fields beyond the field-scan bound truncate instead of caching defaults', async () => {
	const { svc, queries } = makeService(() => groupNode(true, 80000))
	const first = await svc.getGroupMetadata(GROUP)
	assert.equal(first.announce, false, 'the fields sit beyond every bound, so defaults publish for this read')
	await svc.getGroupMetadata(GROUP)
	assert.equal(queries(), 2, 'the unsettled record does not cache as complete')
})

test('fix1558 control: fields without junk parse and cache as before', async () => {
	const { svc, queries } = makeService(() => groupNode(false))
	const first = await svc.getGroupMetadata(GROUP)
	assert.equal(first.announce, true)
	assert.equal(first.memberAddMode, 'all_member')
	await svc.getGroupMetadata(GROUP)
	assert.equal(queries(), 1)
})

test('fix1558 control: tail junk with no fields anywhere stays complete (addendum 14)', async () => {
	const tailJunk = {
		tag: 'group',
		attrs: { id: GROUP, size: '2', subject: 'G' },
		content: [
			{ tag: 'participant', attrs: { jid: '628111@s.whatsapp.net' }, content: [] },
			{ tag: 'participant', attrs: { jid: '628222@s.whatsapp.net' }, content: [] },
			...Array.from({ length: 8193 }, () => ({ tag: 'junk', attrs: {}, content: [] }))
		]
	}
	const { svc, queries } = makeService(() => tailJunk)
	const first = await svc.getGroupMetadata(GROUP)
	assert.equal(first.participants.length, 2)
	await svc.getGroupMetadata(GROUP)
	assert.equal(queries(), 1, 'the field scan reaches the end and proves the fields absent, so the record caches')
})
