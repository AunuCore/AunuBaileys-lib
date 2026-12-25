// fix2623 (HB-676 addendum 295): the query port
// answered a lawful status list inside a Promise
// carrying a definitive refusal field, and the list
// was accepted. The answer carrier now takes the
// iq/error verdict a server error node takes; empty
// refusal spellings on the Promise stay lawful.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ChannelStatusService } from '../dist/esm/services/newsletter-status.js'

const JID = '12345@newsletter'
const definitivePromise = (value, extra) => Object.assign(Promise.resolve(value), extra)
const definitiveThenable = (value) => ({
	error: 'port failed',
	then: (onFulfilled) => onFulfilled(value)
})
const SPELLINGS = [
	['error', { error: 'port failed' }],
	['acknowledged-false', { acknowledged: false }],
	['errors-envelope', { errors: ['port failed'] }]
]
const EMPTY_SPELLINGS = [
	{ error: 0, errors: [], acknowledged: true },
	{ error: '', errors: [], acknowledged: true }
]
const iqError = (err) => err && err.code === 'iq/error'
const listReply = () => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [
		{
			tag: 'statuses',
			attrs: {},
			content: [
				{
					tag: 'status',
					attrs: { id: 'S1', server_id: 'SRV1', t: '1700000000', type: 'text', is_sender: 'true' },
					content: [{ tag: 'plaintext', attrs: { mediatype: 'image' } }]
				}
			]
		}
	]
})

const makeService = (query) =>
	new ChannelStatusService(
		{
			sendNode: async () => {},
			query
		},
		async () => ({ id: JID, viewerRole: 'OWNER' })
	)

for (const [label, extra] of SPELLINGS) {
	test(`fix2623: a lawful list in a definitive ${label} query Promise refuses iq/error`, async () => {
		const service = makeService(() => definitivePromise(listReply(), extra))
		await assert.rejects(service.fetchStatuses(JID), iqError)
	})
}

test('fix2623: a lawful list in a definitive query thenable refuses iq/error', async () => {
	const service = makeService(() => definitiveThenable(listReply()))
	await assert.rejects(service.fetchStatuses(JID), iqError)
})

test('fix2623: a definitive query Promise that later rejects still refuses iq/error, unorphaned', async () => {
	const service = makeService(() =>
		Object.assign(Promise.reject(new Error('late failure')), { error: 'list failed' })
	)
	await assert.rejects(service.fetchStatuses(JID), iqError)
})

test('fix2623 contrast: a server error node keeps the iq/error verdict', async () => {
	const service = makeService(async () => ({
		tag: 'iq',
		attrs: { type: 'error' },
		content: [{ tag: 'error', attrs: { code: '404', text: 'gone' } }]
	}))
	await assert.rejects(service.fetchStatuses(JID), iqError)
})

test('fix2623 control: empty refusal spellings on the query Promise stay lawful', async () => {
	for (const extra of EMPTY_SPELLINGS) {
		const service = makeService(() => definitivePromise(listReply(), extra))
		const entries = await service.fetchStatuses(JID)
		assert.equal(entries.length, 1)
		assert.equal(entries[0].id, 'S1')
		assert.equal(entries[0].serverId, 'SRV1')
	}
})
