// fix2073 (HB-729 addendum 59): seedIdentity/reseedIdentity
// read only identity+registrationId, so an extra field on the
// seed or inside the identity was dropped silently. The key
// set is closed now. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const freshSeed = async () => {
	const other = new EngineSignalProvider(new InMemorySignalStore())
	return {
		identity: await other.identityKeyPair(),
		registrationId: await other.registrationId()
	}
}

const corruptIdentity = (err) => err.code === 'signal/corrupt-identity'

test('fix2073: an unknown key on the seed container refuses corrupt-identity', async () => {
	const seed = await freshSeed()
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	await assert.rejects(provider.seedIdentity({ ...seed, signedPreKey: {} }), corruptIdentity)
	await assert.rejects(provider.reseedIdentity({ ...seed, signedPreKey: {} }), corruptIdentity)
})

test('fix2073: an unknown key inside the identity refuses corrupt-identity', async () => {
	const seed = await freshSeed()
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	const poisoned = { identity: { ...seed.identity, extra: 1 }, registrationId: seed.registrationId }
	await assert.rejects(provider.seedIdentity(poisoned), corruptIdentity)
	await assert.rejects(provider.reseedIdentity(poisoned), corruptIdentity)
})

test('fix2073 control: a clean seed still seeds and reseeds', async () => {
	const seed = await freshSeed()
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	await provider.seedIdentity(seed)
	await provider.reseedIdentity(seed)
	assert.deepEqual(await provider.identityKeyPair(), seed.identity)
})
