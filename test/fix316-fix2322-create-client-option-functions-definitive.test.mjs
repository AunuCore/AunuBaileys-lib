// fix2322 (HB-676 addendum 266): lawful createClient option
// functions (transportFactory, fetchLatestVersion, credsStore
// load/save/clear, tcTokenStore get/set) carrying definitive
// failure fields were accepted at construction. They now take
// the config verdict of their path, like the error-only
// shapes. The client domain keeps its legacy reading: an
// error: 0 / errors: [] field is definitive here, unlike the
// session domain. Fully offline; nothing connects.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'

const isCode = (code) => (err) => err instanceof KernelError && err.code === code
const withFields = (value, fields) => Object.assign(value, fields)
const baseOptions = () => ({
	url: 'wss://example.invalid/ws',
	credsStore: { load: async () => undefined, save: async () => {}, clear: async () => {} },
	tcTokenStore: { get: async () => undefined, set: async () => {} },
	reconnect: { enabled: false },
	transportFactory: () => undefined,
	fetchLatestVersion: async () => [2, 3000, 1056665813]
})

test('fix2322 control: lawful option functions construct idle', async () => {
	const options = baseOptions()
	options.fetchLatestVersion = withFields(options.fetchLatestVersion, { error: '' })
	const client = createClient(options)
	try {
		assert.equal(client.session.state(), 'idle')
	} finally {
		await client.end()
	}
})

for (const [label, mutate, code] of [
	['transportFactory error', (o) => { o.transportFactory = withFields(o.transportFactory, { error: 'refused' }) }, 'config/bad-client-options'],
	['transportFactory error-zero (client domain)', (o) => { o.transportFactory = withFields(o.transportFactory, { error: 0 }) }, 'config/bad-client-options'],
	['fetchLatestVersion acknowledged-false', (o) => { o.fetchLatestVersion = withFields(o.fetchLatestVersion, { acknowledged: false }) }, 'config/bad-client-options'],
	['credsStore.load errors', (o) => { o.credsStore.load = withFields(o.credsStore.load, { errors: ['refused'] }) }, 'config/invalid-creds-store'],
	['credsStore.save error', (o) => { o.credsStore.save = withFields(o.credsStore.save, { error: 'refused' }) }, 'config/invalid-creds-store'],
	['credsStore.clear acknowledged-false', (o) => { o.credsStore.clear = withFields(o.credsStore.clear, { acknowledged: false }) }, 'config/invalid-creds-store'],
	['tcTokenStore.get error-zero (client domain)', (o) => { o.tcTokenStore.get = withFields(o.tcTokenStore.get, { error: 0 }) }, 'config/bad-client-options'],
	['tcTokenStore.set errors-empty (client domain)', (o) => { o.tcTokenStore.set = withFields(o.tcTokenStore.set, { errors: [] }) }, 'config/bad-client-options'],
	['error-only credsStore contrast', (o) => { o.credsStore = { error: 'refused' } }, 'config/invalid-creds-store']
]) {
	test(`fix2322: ${label} refuses construction`, () => {
		const options = baseOptions()
		mutate(options)
		assert.throws(() => createClient(options), isCode(code))
	})
}
