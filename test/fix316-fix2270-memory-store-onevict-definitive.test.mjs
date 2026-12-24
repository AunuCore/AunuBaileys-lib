// fix2270 (HB-775 addendum 37): a lawful onEvict hook
// carrying a definitive field was accepted and bound, and
// the store served saves and loads under a hook the host
// had declared failed. The constructor now judges it.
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
	test(`fix2270: an onEvict hook with a definitive ${field} field refuses invalid-eviction-hook`, () => {
		const onEvict = () => {}
		onEvict[field] = value
		assert.throws(() => new InMemorySignalStore({ onEvict }), (err) => err.code === 'config/invalid-eviction-hook')
	})
}

test('fix2270 control: a plain hook still constructs and the store serves save/load', async () => {
	const store = new InMemorySignalStore({ onEvict: () => {} })
	const provider = new EngineSignalProvider(store)
	const identity = await provider.identityKeyPair()
	await store.savePeerIdentity('628111.0', identity.publicKey)
	assert.deepEqual(await store.loadPeerIdentity('628111.0'), identity.publicKey)
})

test('fix2270 control: empty definitive fields on the hook stay lawful', () => {
	const onEvict = () => {}
	onEvict.error = ''
	onEvict.errors = []
	onEvict.acknowledged = true
	assert.ok(new InMemorySignalStore({ onEvict }))
})

test('fix2270 contrast: an error-only hook keeps invalid-eviction-hook', () => {
	assert.throws(
		() => new InMemorySignalStore({ onEvict: { error: 'store unavailable' } }),
		(err) => err.code === 'config/invalid-eviction-hook'
	)
})
