// Fix 3.0.21 regression tests — HB-976 addendum 1: a bootstrap
// heal mint was invisible to `signedPreKeyChanged`. A partially
// restored store (identity A beside a signed pre-key signed by B)
// healed by minting a fresh signed pre-key under A, but the bundle
// reported changed=false, so the client's sufficient-count path
// skipped the upload and the server kept serving the unverifiable
// old bundle.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

test('HB-976 add. 1: a heal mint reports signedPreKeyChanged on the first bundle', async () => {
	// Identity A with its own signed pre-key 1, minted by a donor.
	const donorStore = new InMemorySignalStore()
	const donor = new EngineSignalProvider(donorStore)
	const identityA = await donor.identityKeyPair()
	const signedByA = await donor.generateSignedPreKey(1)

	// Identity B: the store under test holds B beside A's signed
	// pre-key — the partial-restore shape the heal exists for. Seed
	// it the way a restore produces it: A's material lands first,
	// then the identity slot is replaced by B.
	const identityB = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	assert.notDeepEqual(identityB.publicKey, identityA.publicKey)
	const store = new InMemorySignalStore()
	await store.saveIdentity(identityA)
	await store.saveSignedPreKey(signedByA)
	await store.saveRegistrationId(1234)
	await store.saveIdentity(identityB)

	// A fresh provider instance over the restored store: bootstrap
	// heals by minting signed pre-key 2 under B.
	const restored = new EngineSignalProvider(store)
	const bundle = await restored.ownPreKeyBundle({ oneTimeCount: 0 })
	assert.equal(bundle.signedPreKey.keyId, 2, 'the heal minted the next id under the stored identity')
	assert.equal(bundle.signedPreKeyChanged, true, 'the heal mint must be reported as a change')

	// The next bundle carries the same signed pre-key: no change.
	const again = await restored.ownPreKeyBundle({ oneTimeCount: 0 })
	assert.equal(again.signedPreKey.keyId, 2)
	assert.equal(again.signedPreKeyChanged, false)
})

test('HB-976 add. 1 control: a fresh bootstrap bundle reports no change, a rotation does', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	const fresh = await provider.ownPreKeyBundle({ oneTimeCount: 0 })
	assert.equal(fresh.signedPreKey.keyId, 1)
	assert.equal(fresh.signedPreKeyChanged, false)

	const rotated = await provider.ownPreKeyBundle({ oneTimeCount: 0, rotateSignedPreKey: true })
	assert.equal(rotated.signedPreKey.keyId, 2)
	assert.equal(rotated.signedPreKeyChanged, true)

	const settled = await provider.ownPreKeyBundle({ oneTimeCount: 0 })
	assert.equal(settled.signedPreKeyChanged, false)
})
