// fix332-fix1615 — batch 3.0.32 item 47 (HB-631 addendum 32,
// run-3073): a Mex query in flight at dispose() still returned
// its payload, and after a start() the old generation's payload
// resolved into the new generation as a fresh result. The
// latch (and generation) is now re-judged after the await.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MexTransportService } from '../dist/esm/services/mex-transport.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const hasCode = (code) => (err) => err && err.code === code

const mexResult = (payload) => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'result', attrs: {}, content: new TextEncoder().encode(JSON.stringify({ data: { op: payload } })) }]
})

const makeService = (responder) => {
	const port = {
		sendNode: () => {},
		query: async (node) => responder(node),
		onNode: () => () => {},
		state: () => 'registered',
		creds: () => ({ me: { id: '628111@s.whatsapp.net' }, registrationId: 42 }),
		signal: undefined,
		identity: undefined
	}
	const service = new MexTransportService(port)
	service.start()
	return service
}

test('fix1615: a payload settling after dispose is refused, not returned', async () => {
	const service = makeService(async () => {
		await sleep(30)
		return mexResult(42)
	})
	const pending = service.executeMexQuery({}, '123', 'op')
	service.dispose()
	await assert.rejects(pending, hasCode('service/disposed'))
})

test('fix1615: an old-generation payload does not resolve into the new generation', async () => {
	const service = makeService(async () => {
		await sleep(30)
		return mexResult(42)
	})
	const pending = service.executeMexQuery({}, '123', 'op')
	service.dispose()
	service.start()
	await assert.rejects(pending, hasCode('service/disposed'))
	assert.equal(await service.executeMexQuery({}, '123', 'op'), 42, 'a fresh query in the new generation still works')
})

test('fix1615: a query settling while live returns its payload', async () => {
	const service = makeService(async () => mexResult(42))
	assert.equal(await service.executeMexQuery({}, '123', 'op'), 42)
})
