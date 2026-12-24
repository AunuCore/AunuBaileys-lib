// fix2506 (HB-975 addendum 127): a lawful IqClient port
// record or query slot carrying a definitive refusal field
// was accepted at construction — only liveness was judged.
// Each now takes the service/invalid-request verdict an
// error-only port takes. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { IqClient } from '../dist/esm/services/iq.js'

const invalidRequest = (err) => err && err.code === 'service/invalid-request'
const iqAnswer = () => ({ tag: 'iq', attrs: { type: 'result' }, content: [{ tag: 'ping', attrs: {} }] })
const lawfulPort = () => ({ query: async () => iqAnswer() })

test('fix2506 control: a lawful port with empty error spellings constructs and queries', async () => {
	const port = lawfulPort()
	port.error = 0
	port.errors = []
	port.acknowledged = true
	port.query.error = ''
	const client = new IqClient(port)
	const result = await client.queryIq({ to: 's.whatsapp.net', xmlns: 'urn:x', type: 'get' })
	assert.equal(result.tag, 'iq')
})

test('fix2506: a definitive port record refuses construction', () => {
	for (const extra of [{ error: 'refused' }, { acknowledged: false }, { errors: ['refused'] }]) {
		const port = Object.assign(lawfulPort(), extra)
		assert.throws(() => new IqClient(port), invalidRequest, JSON.stringify(extra))
	}
})

test('fix2506: a definitive query slot refuses construction', () => {
	for (const extra of [{ error: 'refused' }, { acknowledged: false }, { errors: ['refused'] }]) {
		const port = lawfulPort()
		Object.assign(port.query, extra)
		assert.throws(() => new IqClient(port), invalidRequest, JSON.stringify(extra))
	}
})

test('fix2506 contrast: an error-only port refuses the same way', () => {
	assert.throws(() => new IqClient({ error: 'refused' }), invalidRequest)
})
