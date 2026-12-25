// fix2621 (HB-1007 addendum 13): the metadata fetch
// answered lawful OWNER metadata inside a Promise
// carrying a definitive refusal field, and the admin
// gate opened and the post sent. The answer carrier
// now takes the metadata-mismatch verdict error-only
// metadata takes; empty refusal spellings on the
// Promise stay lawful. Fully offline.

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
const mismatch = (err) => err && err.code === 'newsletter-status/metadata-mismatch'
const ownerMetadata = () => ({ id: JID, viewerRole: 'OWNER' })

const makeService = (fetchMetadata) => {
	let sends = 0
	const service = new ChannelStatusService(
		{
			sendNode: async () => {
				sends += 1
			}
		},
		fetchMetadata
	)
	return { service, sends: () => sends }
}

for (const [label, extra] of SPELLINGS) {
	test(`fix2621: OWNER metadata in a definitive ${label} fetch Promise refuses metadata-mismatch`, async () => {
		const { service, sends } = makeService(() => definitivePromise(ownerMetadata(), extra))
		await assert.rejects(service.postStatus({ jid: JID, content: { text: 'hi' } }), mismatch)
		assert.equal(sends(), 0, 'nothing sent behind refused metadata')
	})
}

test('fix2621: OWNER metadata in a definitive fetch thenable refuses metadata-mismatch', async () => {
	const { service, sends } = makeService(() => definitiveThenable(ownerMetadata()))
	await assert.rejects(service.postStatus({ jid: JID, content: { text: 'hi' } }), mismatch)
	assert.equal(sends(), 0)
})

test('fix2621: a definitive fetch Promise that later rejects still refuses metadata-mismatch, unorphaned', async () => {
	const { service, sends } = makeService(() =>
		Object.assign(Promise.reject(new Error('late failure')), { error: 'metadata failed' })
	)
	await assert.rejects(service.postStatus({ jid: JID, content: { text: 'hi' } }), mismatch)
	assert.equal(sends(), 0)
})

test('fix2621 contrast: error-only metadata keeps the metadata-mismatch verdict', async () => {
	const { service, sends } = makeService(async () => ({ error: 'metadata failed' }))
	await assert.rejects(service.postStatus({ jid: JID, content: { text: 'hi' } }), mismatch)
	assert.equal(sends(), 0)
})

test('fix2621 control: empty refusal spellings on the fetch Promise stay lawful', async () => {
	for (const extra of EMPTY_SPELLINGS) {
		const { service, sends } = makeService(() => definitivePromise(ownerMetadata(), extra))
		const result = await service.postStatus({ jid: JID, content: { text: 'hi' } })
		assert.equal(result.type, 'text')
		assert.equal(sends(), 1)
	}
})
