// fix328-fix1264-approval-record-requires-jid.test.mjs
// HB-849 add.36: an approval-request record without a
// jid surfaced as a requester no approve/reject call
// could act on, inflating the requester count.

import assert from 'node:assert/strict'
import test, { after } from 'node:test'

import { GroupsService, parseApprovalRequestRecords } from '../dist/esm/services/groups.js'

const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const reqNode = (entries) => ({
	tag: 'membership_approval_requests', attrs: {},
	content: entries.map((attrs) => ({ tag: 'membership_approval_request', attrs }))
})

test('fix1264: a jid-less approval record is omitted', () => {
	const records = parseApprovalRequestRecords(reqNode([{ t: '1700000000', id: 'req-1' }]))
	assert.equal(records.length, 0)
})

test('fix1264 control: a valid requester jid surfaces', () => {
	const records = parseApprovalRequestRecords(reqNode([{ jid: '628111@s.whatsapp.net', t: '1700000000' }]))
	assert.equal(records.length, 1)
	assert.equal(records[0].jid, '628111@s.whatsapp.net')
})

test('fix1264 control: a garbage jid still omits the record', () => {
	const records = parseApprovalRequestRecords(reqNode([{ jid: '123@newsletter', t: '1700000000' }]))
	assert.equal(records.length, 0)
})

test('fix1264: the list surface carries no requester-less record', async () => {
	const port = {
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [reqNode([{ t: '1700000000', id: 'req-1' }, { jid: '628111@s.whatsapp.net', t: '1700000001' }])] })
	}
	const bus = { on: () => () => {}, emit: () => {} }
	const svc = new GroupsService(port, bus)
	svc.start()
	const listed = await svc.requestParticipantsList('120363111111111111@g.us')
	assert.equal(listed.length, 1)
	assert.equal(listed.filter((r) => r.jid === undefined).length, 0)
	svc.dispose()
})
