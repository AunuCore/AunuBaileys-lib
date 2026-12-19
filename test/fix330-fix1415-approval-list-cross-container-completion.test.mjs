// fix330-fix1415 — HB-795 addendum 85 (batch 3.0.30 item 48):
// the approval-list merge across containers was first-wins
// whole-record, so a sparse {jid} record in the first
// membership_approval_requests container swallowed the rich
// {jid, request_method, t} copy in the second — the
// per-attribute completion of addendum 68 stopped at the
// container boundary. The merge now completes per
// attribute across containers (group and community).

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'
import { GroupsService } from '../dist/esm/services/groups.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const iqResult = (content) => node('iq', { type: 'result' }, content)
const container = (entries) =>
	node('membership_approval_requests', {}, entries.map((attrs) => node('membership_approval_request', attrs)))

const makeGroups = (containers) => {
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: async () => iqResult(containers)
	}
	const svc = new GroupsService(port, new TypedBus())
	svc.start()
	return svc
}

test('fix1415: a sparse first container completes from the rich second container', async () => {
	const svc = makeGroups([
		container([{ jid: '628111@s.whatsapp.net' }]),
		container([{ jid: '628111@s.whatsapp.net', request_method: 'invite_link', t: '1700000000' }])
	])
	const records = await svc.requestParticipantsList('120363111111111111@g.us')
	assert.equal(records.length, 1)
	assert.deepEqual(Object.keys(records[0]).sort(), ['jid', 'request_method', 't'])
	assert.equal(records[0].request_method, 'invite_link')
	assert.equal(records[0].t, '1700000000')
	svc.dispose()
})

test('fix1415: completion crosses containers under the folded hosted key too', async () => {
	const svc = makeGroups([
		container([{ jid: '628111@hosted' }]),
		container([{ jid: '628111@s.whatsapp.net', request_method: 'invite_link', t: '1700000000' }])
	])
	const records = await svc.requestParticipantsList('120363111111111111@g.us')
	assert.equal(records.length, 1, 'the hosted and plain statements are one requester')
	assert.equal(records[0].jid, '628111@hosted', 'the first stated form stays')
	assert.equal(records[0].request_method, 'invite_link')
	svc.dispose()
})

test('fix1415: the community list completes across containers the same way', async () => {
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		creds: () => ({ me: { id: '628111@s.whatsapp.net' } }),
		query: async () =>
			iqResult([
				container([{ jid: '628111@s.whatsapp.net' }]),
				container([{ jid: '628111@s.whatsapp.net', request_method: 'invite_link', t: '1700000000' }])
			])
	}
	const svc = new CommunitiesService(port, new TypedBus())
	const records = await svc.communityRequestParticipantsList('120363111111111111@g.us')
	assert.equal(records.length, 1)
	assert.equal(records[0].request_method, 'invite_link')
	assert.equal(records[0].t, '1700000000')
	svc.dispose()
})

test('fix1415 control: the first stated attribute wins over a later container', async () => {
	const svc = makeGroups([
		container([{ jid: '628111@s.whatsapp.net', t: '1700000001' }]),
		container([{ jid: '628111@s.whatsapp.net', t: '1700000002', request_method: 'invite_link' }])
	])
	const records = await svc.requestParticipantsList('120363111111111111@g.us')
	assert.equal(records.length, 1)
	assert.equal(records[0].t, '1700000001', 'completion fills only unstated attributes')
	assert.equal(records[0].request_method, 'invite_link')
	svc.dispose()
})

test('fix1415 control: distinct requesters across containers stay distinct', async () => {
	const svc = makeGroups([
		container([{ jid: '628111@s.whatsapp.net' }]),
		container([{ jid: '628222@s.whatsapp.net', request_method: 'invite_link' }])
	])
	const records = await svc.requestParticipantsList('120363111111111111@g.us')
	assert.equal(records.length, 2)
	svc.dispose()
})
