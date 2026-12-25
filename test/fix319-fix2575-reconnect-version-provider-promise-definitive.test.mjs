// fix2575 (HB-798 addendum 7): a lawful version inside a
// versionProvider Promise carrying a definitive refusal
// field on the Promise object itself bound the connect
// payload — the settled array was judged (fix2208), the
// carrier was not. It now takes the failed-fetch path (no
// version), like the error-only answer already did. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'

const definitive = (value, extra) => Object.assign(Promise.resolve(value), extra)

const runWithProvider = async (versionProvider) => {
	let factoryArg
	let socketConnects = 0
	const manager = createReconnectManager({
		connect(arg) {
			factoryArg = arg
			return {
				events: { on: () => () => {} },
				connect: async () => {
					socketConnects += 1
				},
				end: async () => {}
			}
		},
		versionProvider,
		sleep: async () => {},
		maxAttempts: 2,
		antiBan: false
	})
	await manager.start()
	assert.equal(manager.running, true)
	assert.equal(socketConnects, 1)
	await manager.dispose()
	return factoryArg
}

for (const extra of [{ error: 'refused' }, { acknowledged: false }, { errors: ['refused'] }]) {
	test(`fix2575: a definitive versionProvider Promise (${JSON.stringify(extra)}) reaches the factory as no version`, async () => {
		assert.deepEqual(await runWithProvider(() => definitive([2, 3000, 999], extra)), {})
	})
}

test('fix2575 contrast: an error-only provider answer reaches the factory as no version', async () => {
	assert.deepEqual(await runWithProvider(async () => ({ error: 'refused' })), {})
})

test('fix2575 control: a versionProvider Promise with empty error spellings binds the version', async () => {
	for (const extra of [{ acknowledged: true, error: 0, errors: [] }, { error: '' }]) {
		assert.deepEqual(await runWithProvider(() => definitive([2, 3000, 999], extra)), { version: [2, 3000, 999] })
	}
})
