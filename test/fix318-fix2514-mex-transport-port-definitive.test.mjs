// fix2514 (HB-975 addendum 128): the public
// MexTransportService constructor delegated to IqClient, so
// a lawful port record or query slot carrying a definitive
// refusal field was accepted on this surface too. The
// IqClient judgement (fix2506) now refuses it here with the
// same service/invalid-request verdict an error-only port
// takes. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MexTransportService } from '../dist/esm/services/mex-transport.js'

const invalidRequest = (err) => err && err.code === 'service/invalid-request'
const mexAnswer = () => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'result', attrs: {}, content: JSON.stringify({ data: { path: { ok: 1 } } }) }]
})
const lawfulPort = () => ({ query: async () => mexAnswer() })

test('fix2514 control: a lawful port with empty error spellings constructs and executes', async () => {
	const port = lawfulPort()
	port.error = 0
	port.query.errors = []
	const service = new MexTransportService(port)
	service.start()
	assert.deepEqual(await service.executeMexQuery({}, 'qid', 'path'), { ok: 1 })
	service.dispose()
})

test('fix2514: a definitive port record refuses construction', () => {
	for (const extra of [{ error: 'refused' }, { acknowledged: false }, { errors: ['refused'] }]) {
		assert.throws(() => new MexTransportService(Object.assign(lawfulPort(), extra)), invalidRequest, JSON.stringify(extra))
	}
})

test('fix2514: a definitive query slot refuses construction', () => {
	for (const extra of [{ error: 'refused' }, { acknowledged: false }, { errors: ['refused'] }]) {
		const port = lawfulPort()
		Object.assign(port.query, extra)
		assert.throws(() => new MexTransportService(port), invalidRequest, JSON.stringify(extra))
	}
})

test('fix2514 contrast: an error-only port refuses the same way', () => {
	assert.throws(() => new MexTransportService({ error: 'refused' }), invalidRequest)
})
