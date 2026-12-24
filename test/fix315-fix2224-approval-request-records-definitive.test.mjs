// fix2224 (HB-795 addendum 151): an approval-request
// container, entry, attribute map or content array
// carrying acknowledged:false or a non-empty error beside
// lawful material still surfaced a requester a host could
// approve. A refused container takes the parser's
// invalid-response verdict (a lawful container behind it
// still wins at the candidate merge); a refused entry is
// skipped while lawful entries beside it stand. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { parseApprovalRequestRecords } from '../dist/esm/services/groups.js'

const JID = '628111@s.whatsapp.net'
const OTHER_JID = '628222@s.whatsapp.net'

const entryNode = (jid, extra = {}, attrs = {}) => ({
	tag: 'membership_approval_request',
	attrs: { jid, ...attrs },
	content: [],
	...extra
})
const containerNode = (entries, extra = {}) => ({ tag: 'membership_approval_requests', attrs: {}, content: entries, ...extra })

const invalidResponse = (error) => error.code === 'groups/invalid-response'

test('fix2224: control — a lawful entry surfaces its requester', () => {
	const records = parseApprovalRequestRecords(containerNode([entryNode(JID)]))
	assert.deepEqual(records.map((record) => record.jid), [JID])
})

test('fix2224: contrast — an error-only child surfaces no requester', () => {
	assert.deepEqual(parseApprovalRequestRecords(containerNode([{ tag: 'error', attrs: { code: '404' }, content: [] }])), [])
})

const refusedContainers = [
	['container with a non-empty error', () => containerNode([entryNode(JID)], { error: 'refused' })],
	['container acknowledged:false', () => containerNode([entryNode(JID)], { acknowledged: false })],
	['container content array with a non-empty error', () => {
		const container = containerNode([entryNode(JID)])
		container.content.error = 'refused'
		return container
	}]
]

for (const [label, makeContainer] of refusedContainers) {
	test(`fix2224: records refuse on ${label}`, () => {
		assert.throws(() => parseApprovalRequestRecords(makeContainer()), invalidResponse)
	})
}

const refusedEntries = [
	['entry node with a non-empty error', () => entryNode(JID, { error: 'refused' })],
	['entry node acknowledged:false', () => entryNode(JID, { acknowledged: false })],
	['entry content array with a non-empty error', () => {
		const entry = entryNode(JID)
		entry.content.error = 'refused'
		return entry
	}],
	['attrs with a non-empty error', () => entryNode(JID, {}, { error: 'refused' })],
	['attrs acknowledged:false', () => entryNode(JID, {}, { acknowledged: false })]
]

for (const [label, makeEntry] of refusedEntries) {
	test(`fix2224: no requester surfaces on ${label}`, () => {
		assert.deepEqual(parseApprovalRequestRecords(containerNode([makeEntry()])), [])
	})
}

test('fix2224: a lawful entry beside a refused one still surfaces', () => {
	const records = parseApprovalRequestRecords(containerNode([entryNode(JID, { error: 'refused' }), entryNode(OTHER_JID)]))
	assert.deepEqual(records.map((record) => record.jid), [OTHER_JID])
})
