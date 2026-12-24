// fix2507 (HB-982 addendum 273): a lawful queryIq request
// record, child node or children array carrying a
// definitive refusal field was still sent and answered.
// Each layer now takes the service/invalid-request verdict
// an error-only request takes, before anything is sent.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { IqClient } from '../dist/esm/services/iq.js'

const invalidRequest = (err) => err && err.code === 'service/invalid-request'
const ping = (extra = {}) => ({ tag: 'ping', attrs: {}, ...extra })
const makeClient = () => {
	const sent = []
	const client = new IqClient({
		query: async (node) => {
			sent.push(node)
			return { tag: 'iq', attrs: { type: 'result' }, content: [ping()] }
		}
	})
	return { client, sent }
}
const lawfulRequest = () => ({ to: 's.whatsapp.net', xmlns: 'urn:x', type: 'get', child: ping() })

test('fix2507 control: a lawful request with empty error spellings is sent and answered', async () => {
	const { client, sent } = makeClient()
	const request = lawfulRequest()
	request.error = 0
	request.child.errors = []
	const result = await client.queryIq(request)
	assert.equal(result.content[0].tag, 'ping')
	assert.equal(sent.length, 1)
})

test('fix2507: a definitive request record is refused before sending', async () => {
	for (const extra of [{ error: 'refused' }, { acknowledged: false }, { errors: ['refused'] }]) {
		const { client, sent } = makeClient()
		await assert.rejects(client.queryIq(Object.assign(lawfulRequest(), extra)), invalidRequest, JSON.stringify(extra))
		assert.equal(sent.length, 0, 'nothing was sent')
	}
})

test('fix2507: a definitive child node is refused before sending', async () => {
	for (const extra of [{ error: 'refused' }, { acknowledged: false }, { errors: ['refused'] }]) {
		const { client, sent } = makeClient()
		const request = lawfulRequest()
		request.child = ping(extra)
		await assert.rejects(client.queryIq(request), invalidRequest, JSON.stringify(extra))
		assert.equal(sent.length, 0, 'nothing was sent')
	}
})

test('fix2507: a definitive children array or child content carrier is refused before sending', async () => {
	const { client, sent } = makeClient()
	const children = [ping()]
	children.error = 'refused'
	await assert.rejects(
		client.queryIq({ to: 's.whatsapp.net', xmlns: 'urn:x', type: 'get', children }),
		invalidRequest
	)
	const child = ping()
	child.content = [ping()]
	child.content.acknowledged = false
	await assert.rejects(
		client.queryIq({ to: 's.whatsapp.net', xmlns: 'urn:x', type: 'get', child }),
		invalidRequest
	)
	assert.equal(sent.length, 0, 'nothing was sent')
})

test('fix2507 contrast: an error-only request refuses the same way', async () => {
	const { client, sent } = makeClient()
	await assert.rejects(client.queryIq({ error: 'refused' }), invalidRequest)
	assert.equal(sent.length, 0)
})
