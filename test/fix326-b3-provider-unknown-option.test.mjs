// fix326-b3-provider-unknown-option.test.mjs — batch
// 3.0.26 B3 item 72 (HB-729 addendum 32): unknown
// EngineSignalProvider constructor option keys were ignored
// silently — a typo'd bound or store-failure seam never
// applied. The constructor now refuses them.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const codeOf = (fn) => {
	try {
		fn()
		return 'NO-THROW'
	} catch (err) {
		return err && typeof err.code === 'string' ? err.code : `RAW:${String(err)}`
	}
}

test('item 72: a typo operationTimeoutMS is refused at construction', () => {
	assert.equal(
		codeOf(() => new EngineSignalProvider(new InMemorySignalStore(), { operationTimeoutMS: 5 })),
		'signal/invalid-argument'
	)
})

test('item 72: a typo onStoreFailur is refused at construction', () => {
	assert.equal(
		codeOf(() => new EngineSignalProvider(new InMemorySignalStore(), { onStoreFailur: () => {} })),
		'signal/invalid-argument'
	)
})

test('item 72 control: the known options still construct and bound', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore(), {
		operationTimeoutMs: 30000,
		onStoreFailure: () => {}
	})
	assert.ok((await provider.identityKeyPair()) !== undefined)
})
