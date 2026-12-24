// fix2264 (HB-676 addendum 263): lawful credsStore/
// tcTokenStore records or routingInfo/certRootPublicKey
// bytes beside a definitive refusal field were accepted at
// construction. They now take the same config verdicts as
// the error-only shapes.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'

const isCode = (code) => (err) => err instanceof KernelError && err.code === code
const withFields = (value, fields) => Object.assign(value, fields)
const baseOptions = () => ({
	url: 'wss://example.invalid/ws',
	credsStore: { load: async () => undefined, save: async () => {} },
	tcTokenStore: { get: async () => undefined, set: async () => {} },
	routingInfo: Buffer.from([1, 2, 3, 4]),
	certRootPublicKey: Buffer.alloc(32, 5),
	reconnect: { enabled: false },
	fetchLatestVersion: async () => [2, 3000, 1056665813]
})

test('fix2264 control: lawful stores and bytes construct idle', async () => {
	const client = createClient(baseOptions())
	try {
		assert.equal(client.session.state(), 'idle')
	} finally {
		await client.end()
	}
})

for (const [label, mutate, code] of [
	['credsStore error', (o) => { o.credsStore = { ...o.credsStore, error: 'refused' } }, 'config/invalid-creds-store'],
	['tcTokenStore acknowledged-false', (o) => { o.tcTokenStore = { ...o.tcTokenStore, acknowledged: false } }, 'config/bad-client-options'],
	['routingInfo bytes error', (o) => { o.routingInfo = withFields(Buffer.from([1, 2, 3, 4]), { error: 'refused' }) }, 'config/bad-client-options'],
	['certRootPublicKey bytes acknowledged-false', (o) => { o.certRootPublicKey = withFields(Buffer.alloc(32, 5), { acknowledged: false }) }, 'config/bad-client-options'],
	['error-only credsStore contrast', (o) => { o.credsStore = { error: 'refused' } }, 'config/invalid-creds-store']
]) {
	test(`fix2264: ${label} refuses construction`, () => {
		const options = baseOptions()
		mutate(options)
		assert.throws(() => createClient(options), isCode(code))
	})
}
