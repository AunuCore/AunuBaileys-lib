// fix328-fix1174 — batch 3.0.28 item 8 (HB-795 addendum 68):
// bulk participating skipped a duplicate id before parsing,
// so a sparse first copy ({id} alone) shadowed the rich
// copy's subject/creator/roster in return, cache and emit;
// approval records deduped the same way, losing
// request_method/t. A duplicate now completes only the
// fields the first copy left unstated. Trials fail without
// the fix; controls pin the rich-only answer and
// first-stated fields.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'
import { GroupsService, parseApprovalRequestRecords } from '../dist/esm/services/groups.js'

const resultIq = (content) => ({ tag: 'iq', attrs: { type: 'result' }, content })
const sparseGroup = { tag: 'group', attrs: { id: '111@g.us' }, content: [] }
const richGroup = {
	tag: 'group',
	attrs: { id: '111@g.us', subject: 'Rich Group', creator: '628111@s.whatsapp.net', creation: '1700000000' },
	content: [{ tag: 'participant', attrs: { jid: '628111@s.whatsapp.net', type: 'superadmin' } }]
}

test('fix1174: a rich bulk twin completes the sparse first copy', async () => {
	const bus = new TypedBus()
	const emitted = []
	bus.on('groups.update', (payload) => emitted.push(payload))
	const service = new GroupsService({ query: async () => resultIq([{ tag: 'groups', attrs: {}, content: [sparseGroup, richGroup] }]) }, bus)
	const data = await service.fetchAllParticipating()
	const bulk = data['111@g.us']
	assert.equal(bulk.subject, 'Rich Group')
	assert.equal(bulk.owner, '628111@s.whatsapp.net')
	assert.equal(bulk.creation, 1700000000)
	assert.equal(bulk.participants.length, 1)
	const emittedGroup = emitted.flatMap((payload) => payload.groups).find((group) => group.id === '111@g.us')
	assert.equal(emittedGroup.subject, 'Rich Group')
	assert.equal(emittedGroup.participants.length, 1)
	service.dispose()
})

test('fix1174: a rich community twin completes the sparse first copy', async () => {
	const sparseCommunity = { tag: 'community', attrs: { id: '111@g.us' }, content: [] }
	const richCommunity = {
		tag: 'community',
		attrs: { id: '111@g.us', subject: 'Rich Community', creator: '628111@s.whatsapp.net', creation: '1700000000' },
		content: [{ tag: 'participant', attrs: { jid: '628111@s.whatsapp.net', type: 'superadmin' } }]
	}
	const service = new CommunitiesService(
		{ query: async () => resultIq([{ tag: 'communities', attrs: {}, content: [sparseCommunity, richCommunity] }]) },
		new TypedBus()
	)
	const data = await service.communityFetchAllParticipating()
	const bulk = data['111@g.us']
	assert.equal(bulk.subject, 'Rich Community')
	assert.equal(bulk.owner, '628111@s.whatsapp.net')
	assert.equal(bulk.participants.length, 1)
	service.dispose()
})

test('fix1174: a rich approval twin completes the sparse first record', () => {
	const records = parseApprovalRequestRecords({
		tag: 'membership_approval_requests',
		attrs: {},
		content: [
			{ tag: 'membership_approval_request', attrs: { jid: '628111@s.whatsapp.net' } },
			{ tag: 'membership_approval_request', attrs: { jid: '628111@s.whatsapp.net', request_method: 'invite_link', t: '1700000000' } }
		]
	})
	assert.equal(records.length, 1)
	assert.equal(records[0].request_method, 'invite_link')
	assert.equal(records[0].t, '1700000000')
})

test('fix1174 controls: rich-only answers and first-stated fields stand', async () => {
	const service = new GroupsService({ query: async () => resultIq([{ tag: 'groups', attrs: {}, content: [richGroup] }]) }, new TypedBus())
	const control = (await service.fetchAllParticipating())['111@g.us']
	assert.equal(control.subject, 'Rich Group')
	assert.equal(control.participants.length, 1)
	service.dispose()
	const statedFirst = {
		tag: 'group',
		attrs: { id: '111@g.us', subject: 'First Subject' },
		content: []
	}
	const service2 = new GroupsService(
		{ query: async () => resultIq([{ tag: 'groups', attrs: {}, content: [statedFirst, richGroup] }]) },
		new TypedBus()
	)
	const merged = (await service2.fetchAllParticipating())['111@g.us']
	assert.equal(merged.subject, 'First Subject')
	assert.equal(merged.participants.length, 1)
	service2.dispose()
	const controlRecords = parseApprovalRequestRecords({
		tag: 'membership_approval_requests',
		attrs: {},
		content: [
			{ tag: 'membership_approval_request', attrs: { jid: '628111@s.whatsapp.net', request_method: 'invite_link', t: '1700000000' } }
		]
	})
	assert.equal(controlRecords[0].request_method, 'invite_link')
})
