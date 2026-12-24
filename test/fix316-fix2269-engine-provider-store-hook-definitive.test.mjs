// fix2269 (HB-975 addendum 97): a lawful store carrying a
// definitive field, and a lawful onStoreFailure hook carrying
// one, constructed and were used as if the host had not
// declared them failed. The constructor now judges both.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const definitiveFields = [
	['error', 'store unavailable'],
	['errors', [{ message: 'store unavailable' }]],
	['acknowledged', false]
]

for (const [field, value] of definitiveFields) {
	test(`fix2269: a store with a definitive ${field} field refuses invalid-argument`, () => {
		const store = new InMemorySignalStore()
		store[field] = value
		assert.throws(() => new EngineSignalProvider(store), (err) => err.code === 'signal/invalid-argument')
	})

	test(`fix2269: an onStoreFailure hook with a definitive ${field} field refuses invalid-argument`, () => {
		const onStoreFailure = () => {}
		onStoreFailure[field] = value
		assert.throws(
			() => new EngineSignalProvider(new InMemorySignalStore(), { onStoreFailure }),
			(err) => err.code === 'signal/invalid-argument'
		)
	})
}

test('fix2269 control: a plain store and hook still construct and serve identity', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore(), { onStoreFailure: () => {} })
	const identity = await provider.identityKeyPair()
	assert.equal(identity.publicKey.length, 33)
})

test('fix2269 control: empty definitive fields stay lawful', async () => {
	const store = new InMemorySignalStore()
	store.error = ''
	store.errors = []
	store.acknowledged = true
	const onStoreFailure = () => {}
	onStoreFailure.error = 0
	const provider = new EngineSignalProvider(store, { onStoreFailure })
	assert.equal((await provider.identityKeyPair()).publicKey.length, 33)
})

test('fix2269 contrast: error-only store and hook keep invalid-argument', () => {
	assert.throws(() => new EngineSignalProvider({ error: 'store unavailable' }), (err) => err.code === 'signal/invalid-argument')
	assert.throws(
		() => new EngineSignalProvider(new InMemorySignalStore(), { onStoreFailure: { error: 'store unavailable' } }),
		(err) => err.code === 'signal/invalid-argument'
	)
})
