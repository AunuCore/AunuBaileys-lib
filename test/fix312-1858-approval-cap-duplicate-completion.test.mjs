// fix1858 (HB-795 addendum 135): the approval-request cap
// broke the scan at record 1024, so a rich duplicate behind
// a full listing never completed the sparse first copy —
// request_method/t the server stated were lost. The cap now
// stops only new requesters; duplicates complete under the
// examined budget, in the parser and across containers.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { GroupsService, parseApprovalRequestRecords } from '../dist/esm/services/groups.js'

const SPARSE = '628111@s.whatsapp.net'
const entry = (attrs) => ({ tag: 'membership_approval_request', attrs })
const filler = (i) => entry({ jid: `628${100000 + i}@s.whatsapp.net` })

test('fix1858: a rich duplicate behind the cap completes the sparse record', () => {
	const entries = [entry({ jid: SPARSE })]
	for (let i = 0; i < 1023; i += 1) entries.push(filler(i))
	entries.push(entry({ jid: SPARSE, request_method: 'invite_link', t: '1700000000' }))
	const records = parseApprovalRequestRecords({ tag: 'membership_approval_requests', attrs: {}, content: entries })
	assert.equal(records.length, 1024, 'the listing stays at the cap')
	const sparse = records.find((record) => record.jid === SPARSE)
	assert.equal(sparse?.request_method, 'invite_link')
	assert.equal(sparse?.t, '1700000000')
})

test('fix1858: a duplicate in a later container completes across the cap', async () => {
	const first = [entry({ jid: SPARSE })]
	for (let i = 0; i < 1023; i += 1) first.push(filler(i))
	const port = {
		async query() {
			return {
				tag: 'iq',
				attrs: { type: 'result' },
				content: [
					{ tag: 'membership_approval_requests', attrs: {}, content: first },
					{
						tag: 'membership_approval_requests',
						attrs: {},
						content: [entry({ jid: SPARSE, request_method: 'invite_link', t: '1700000000' })]
					}
				]
			}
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
	const groups = new GroupsService(port, new TypedBus())
	groups.start()
	const records = await groups.requestParticipantsList('120363000000000001@g.us')
	assert.equal(records.length, 1024)
	const sparse = records.find((record) => record.jid === SPARSE)
	assert.equal(sparse?.request_method, 'invite_link')
	assert.equal(sparse?.t, '1700000000')
	groups.dispose()
})

test('fix1858 control: a duplicate under the cap completes as before', () => {
	const records = parseApprovalRequestRecords({
		tag: 'membership_approval_requests',
		attrs: {},
		content: [entry({ jid: SPARSE }), entry({ jid: SPARSE, request_method: 'invite_link' })]
	})
	assert.equal(records.length, 1)
	assert.equal(records[0].request_method, 'invite_link')
})
