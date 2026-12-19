// fix332-fix1630-newsletter-fetch-updates-revoked-options
// — HB-1004 addendum 380 (batch 3.0.32 item 62):
// fetchUpdates judged its options with a bare
// Array.isArray — a revoked options proxy threw a raw
// TypeError without a code. The guarded sibling helper
// isArrayValue now answers, so the structured
// invalid-request verdict speaks.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { NewsletterService } from '../dist/esm/services/newsletter.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

const port = {
	query: async () => ({
		tag: 'iq',
		attrs: {},
		content: [{ tag: 'message_updates', attrs: {}, content: [{ tag: 'message', attrs: { server_id: '42', id: 'm1', type: 'text' }, content: undefined }] }]
	})
}

test('control: plain options fetch, array options refuse structured', async () => {
	const svc = new NewsletterService(port)
	const refs = await svc.fetchUpdates('123@newsletter', { count: 5 })
	assert.equal(refs.length, 1)
	assert.equal(refs[0].serverId, '42')
	await assert.rejects(svc.fetchUpdates('123@newsletter', []), hasCode('service/invalid-request'))
	svc.dispose()
})

test('revoked options proxy refuses structured, never a raw TypeError', async () => {
	const svc = new NewsletterService(port)
	const { proxy, revoke } = Proxy.revocable({}, {})
	revoke()
	await assert.rejects(svc.fetchUpdates('123@newsletter', proxy), hasCode('service/invalid-request'))
	svc.dispose()
})
