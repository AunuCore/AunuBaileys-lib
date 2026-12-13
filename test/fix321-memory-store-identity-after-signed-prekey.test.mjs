// Fix 3.0.21 regression tests — HB-625 addendum 21: the in-memory
// store returned a signed pre-key whose signature the provider
// refuses on every use, when the garbage-signature record was
// saved before any identity existed and a genuine identity was
// saved afterwards. The auth-state adapter refuses that record at
// load; the memory store must mirror it, while still returning a
// superseded record (minted under a replaced identity) for the
// provider's re-mint sweep.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

test('HB-625 add. 21: loadSignedPreKey refuses a garbage-signature record after the identity lands', async () => {
	const donor = new EngineSignalProvider(new InMemorySignalStore())
	const identity = await donor.identityKeyPair()
	const genuine = await donor.generateSignedPreKey(1)

	const store = new InMemorySignalStore()
	// No identity stored yet: the signature cannot be checked, so
	// the record lands (the documented save-boundary rule).
	await store.saveSignedPreKey({ ...genuine, signature: new Uint8Array(64).fill(0x5a) })
	await store.saveIdentity(identity)

	await assert.rejects(store.loadSignedPreKey(), (err) => err.code === 'signal/corrupt-signed-pre-key')
	await assert.rejects(store.loadSignedPreKey(1), (err) => err.code === 'signal/corrupt-signed-pre-key')
})

test('HB-625 add. 21 control: a record minted under a replaced identity still loads for re-mint', async () => {
	const store = new InMemorySignalStore()
	const first = new EngineSignalProvider(store)
	await first.identityKeyPair()
	const minted = await first.generateSignedPreKey(1)

	// Replace the identity (the reseed shape): the stored record
	// was minted under the previous identity and must come back so
	// the provider can re-mint it, exactly like the adapter.
	const replacement = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	await store.saveIdentity(replacement)
	const loaded = await store.loadSignedPreKey(1)
	assert.equal(loaded.keyId, minted.keyId)
	assert.deepEqual(loaded.signature, minted.signature)
})

test('HB-625 add. 21 control: a genuine record under the stored identity loads', async () => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	await provider.identityKeyPair()
	const minted = await provider.generateSignedPreKey(1)
	const loaded = await store.loadSignedPreKey()
	assert.equal(loaded.keyId, minted.keyId)
	assert.deepEqual(loaded.signature, minted.signature)
})
