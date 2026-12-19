// fix332-fix1616 — batch 3.0.32 item 48 (HB-1004 addendum 376,
// run-3073): executeMexQuery judged variables with a bare
// Array.isArray, which throws a raw TypeError (no code) on a
// revoked Proxy instead of the structured
// service/invalid-request verdict a plain array receives. The
// probe is now guarded.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { MexTransportService } from '../dist/esm/services/mex-transport.js'

const hasCode = (code) => (err) => err && err.code === code

const makeService = () => {
	const port = {
		sendNode: () => {},
		query: async () => ({
			tag: 'iq',
			attrs: { type: 'result' },
			content: [{ tag: 'result', attrs: {}, content: new TextEncoder().encode(JSON.stringify({ data: { op: 42 } })) }]
		}),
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

test('fix1616: revoked variables take the structured verdict, not a raw throw', async () => {
	const service = makeService()
	const { proxy, revoke } = Proxy.revocable({}, {})
	revoke()
	const err = await service.executeMexQuery(proxy, '123', 'op').then(
		() => undefined,
		(e) => e
	)
	assert.ok(err instanceof KernelError, `expected a structured KernelError, got ${err}`)
	assert.equal(err.code, 'service/invalid-request')
})

test('fix1616: a plain array still takes the structured verdict', async () => {
	const service = makeService()
	await assert.rejects(service.executeMexQuery([], '123', 'op'), hasCode('service/invalid-request'))
})

test('fix1616: a plain object still queries', async () => {
	const service = makeService()
	assert.equal(await service.executeMexQuery({ a: 1 }, '123', 'op'), 42)
})
