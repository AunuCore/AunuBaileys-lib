// fix2622 (HB-676 addendum 294): the sendNode port
// answered a lawful ack inside a Promise carrying a
// definitive refusal field, and the post read as
// posted. The answer carrier now takes the
// send-failed verdict an error-only ack takes; empty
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
const sendFailed = (err) => err && err.code === 'newsletter-status/send-failed'

const makeService = (sendNode) => {
	let sends = 0
	const service = new ChannelStatusService(
		{
			sendNode: (...args) => {
				sends += 1
				return sendNode(...args)
			}
		},
		async () => ({ id: JID, viewerRole: 'OWNER' })
	)
	return { service, sends: () => sends }
}

for (const [label, extra] of SPELLINGS) {
	test(`fix2622: a lawful ack in a definitive ${label} sendNode Promise refuses send-failed`, async () => {
		const { service, sends } = makeService(() => definitivePromise({ id: 'M1' }, extra))
		await assert.rejects(service.postStatus({ jid: JID, content: { text: 'hi' } }), sendFailed)
		assert.equal(sends(), 1)
	})
}

test('fix2622: a lawful ack in a definitive sendNode thenable refuses send-failed', async () => {
	const { service, sends } = makeService(() => definitiveThenable({ id: 'M1' }))
	await assert.rejects(service.postStatus({ jid: JID, content: { text: 'hi' } }), sendFailed)
	assert.equal(sends(), 1)
})

test('fix2622: a definitive sendNode Promise that later rejects still refuses send-failed, unorphaned', async () => {
	const { service } = makeService(() =>
		Object.assign(Promise.reject(new Error('late failure')), { error: 'not sent' })
	)
	await assert.rejects(service.postStatus({ jid: JID, content: { text: 'hi' } }), sendFailed)
})

test('fix2622 contrast: an error-only ack keeps the send-failed verdict', async () => {
	const { service } = makeService(async () => ({ error: 'not sent' }))
	await assert.rejects(service.postStatus({ jid: JID, content: { text: 'hi' } }), sendFailed)
})

test('fix2622 control: empty refusal spellings on the sendNode Promise stay lawful', async () => {
	for (const extra of EMPTY_SPELLINGS) {
		const { service, sends } = makeService(() => definitivePromise({ id: 'M1' }, extra))
		const result = await service.postStatus({ jid: JID, content: { text: 'hi' } })
		assert.equal(result.type, 'text')
		assert.equal(sends(), 1)
	}
})
