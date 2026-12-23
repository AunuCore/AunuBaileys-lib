// fix311-1760 — HB-982 addendum 204: attribute order decided
// an approval record's fate — a jid behind 64 valid attributes
// or 512 blank ones was dropped with the record. The jid is
// read directly ahead of the budgeted enumeration; the caps
// bound only optional attributes. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { parseApprovalRequestRecords } from '../dist/esm/services/groups.js'

const JID = '628111@s.whatsapp.net'
const entryOf = (attrs) => ({
	tag: 'result',
	attrs: {},
	content: [{ tag: 'membership_approval_request', attrs }]
})

test('fix1760: a jid behind the attribute caps still surfaces', () => {
	const manyValid = {}
	for (let i = 0; i < 64; i += 1) manyValid[`attr${i}`] = `v${i}`
	manyValid.jid = JID
	const behindValid = parseApprovalRequestRecords(entryOf(manyValid))
	assert.equal(behindValid.length, 1, 'the requester behind 64 valid attrs surfaces')
	assert.equal(behindValid[0].jid, JID)

	const manyBlank = {}
	for (let i = 0; i < 600; i += 1) manyBlank[`blank${i}`] = ' '
	manyBlank.jid = JID
	const behindBlank = parseApprovalRequestRecords(entryOf(manyBlank))
	assert.equal(behindBlank.length, 1, 'the requester behind 600 blank attrs surfaces')
	assert.equal(behindBlank[0].jid, JID)
})

test('fix1760 control: a normal record and a jid-less record behave as before', () => {
	const normal = parseApprovalRequestRecords(entryOf({ jid: JID, request_method: 'invite_link' }))
	assert.equal(normal.length, 1)
	assert.equal(normal[0].request_method, 'invite_link')
	assert.equal(parseApprovalRequestRecords(entryOf({ request_method: 'invite_link' })).length, 0, 'no jid, no record')
})
