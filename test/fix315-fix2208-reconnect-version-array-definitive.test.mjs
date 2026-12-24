// fix2208 (HB-798 addendum 6): a version array carrying a
// definitive refusal field was forwarded to the factory —
// a version from a read the provider declared failed bound
// the connect payload. It now takes the failed-fetch path
// (no version), like the error-only answer already did.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'

const runWithProvider = async (provided) => {
	let factoryArg
	const manager = createReconnectManager({
		connect(arg) {
			factoryArg = arg
			return {
				events: { on: () => () => {} },
				connect: async () => {},
				end: async () => {}
			}
		},
		versionProvider: async () => provided,
		sleep: async () => {},
		maxAttempts: 2,
		antiBan: false
	})
	await manager.start()
	assert.equal(manager.running, true)
	await manager.dispose()
	return factoryArg
}

const versionWith = (fields) => Object.assign([2, 3000, 999], fields)

for (const [label, provided] of [
	['array error', versionWith({ error: 'refused' })],
	['array acknowledged-false', versionWith({ acknowledged: false })],
	['error-only contrast', { error: 'refused' }]
]) {
	test(`fix2208: a ${label} provider answer reaches the factory as no version`, async () => {
		assert.deepEqual(await runWithProvider(provided), {})
	})
}

test('fix2208 control: a lawful version array reaches the factory', async () => {
	for (const provided of [[2, 3000, 999], versionWith({ acknowledged: true, error: null }), versionWith({ error: '' })]) {
		assert.deepEqual(await runWithProvider(provided), { version: [2, 3000, 999] })
	}
})
