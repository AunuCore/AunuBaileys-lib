// fix332-fix1642-approval-proto-key-budget — HB-982
// addendum 196 (batch 3.0.32 item 74): a `__proto__`
// attribute key spent the approval copy budget without
// landing — assignment to the plain record is a
// prototype-setter no-op, yet `copied` rose, so
// `__proto__` + 63 fillers exhausted the budget before
// the requester jid was read and the request vanished
// silently. The key is now skipped before the copy.

import assert from 'node:assert/strict'
import test from 'node:test'

import { parseApprovalRequestRecords } from '../dist/esm/services/groups.js'

const nodeWith = (attrs) => ({
	tag: 'iq',
	attrs: {},
	content: [{ tag: 'membership_approval_request', attrs, content: undefined }]
})

const fillers = Array.from({ length: 63 }, (_, i) => `"a${i}":"v${i}"`).join(',')

test('control: 63 fillers plus a jid surface the requester', () => {
	const records = parseApprovalRequestRecords(nodeWith(JSON.parse(`{${fillers},"jid":"123@s.whatsapp.net"}`)))
	assert.equal(records.length, 1)
	assert.equal(records[0].jid, '123@s.whatsapp.net')
})

test('a leading __proto__ key does not eat the copy budget ahead of the jid', () => {
	const records = parseApprovalRequestRecords(nodeWith(JSON.parse(`{"__proto__":"x",${fillers},"jid":"123@s.whatsapp.net"}`)))
	assert.equal(records.length, 1)
	assert.equal(records[0].jid, '123@s.whatsapp.net')
})

test('control: __proto__ beside a jid alone still surfaces the requester', () => {
	const records = parseApprovalRequestRecords(nodeWith(JSON.parse('{"__proto__":"x","jid":"123@s.whatsapp.net"}')))
	assert.equal(records.length, 1)
	assert.equal(records[0].jid, '123@s.whatsapp.net')
})
