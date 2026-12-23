// fix2033 (HB-913 addendum 9): a non-array peerIdentityIds answer
// broke the pin sweep silently — old-era TOFU pins survived a
// reseed with no host signal, where a throwing enumeration
// seams. It now takes the throw/seam path. Offline.
import assert from 'node:assert/strict'
import test from 'node:test'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const wrapStore = (inner, overrides) => new Proxy(inner, {
	get(target, prop) {
		if (prop in overrides) return overrides[prop]
		const value = target[prop]
		return typeof value === 'function' ? value.bind(target) : value
	}
})


const setup = async () => {
	const inner = new InMemorySignalStore()
	const seams = []
	let enumerationAnswer
	const provider = new EngineSignalProvider(wrapStore(inner, {
		peerIdentityIds: async () => enumerationAnswer
	}), { onStoreFailure: (err) => seams.push(err) })
	// Bootstrap under a lawful enumeration, then plant the
	// old-era record and arm the fault for the reseed.
	enumerationAnswer = []
	await provider.identityKeyPair()
	const other = new EngineSignalProvider(new InMemorySignalStore())
	const seed = {
		identity: await other.identityKeyPair(),
		registrationId: await other.registrationId()
	}
	return {
		inner,
		provider,
		seams,
		seed,
		arm: (answer) => { enumerationAnswer = answer }
	}
}

const plantPin = async (inner, seed) => {
	await inner.savePeerIdentity('628222.0', seed.identity.publicKey)
}

for (const answer of [0, '', 'ERR', true, Number.NaN, {}, false, null]) {
	test(`fix2033: a pin enumeration of ${String(answer)} seams during reseed`, async () => {
		const { inner, provider, seams, seed, arm } = await setup()
		await plantPin(inner, seed)
		arm(answer)
		await provider.reseedIdentity(seed)
		assert.ok(seams.length > 0, 'the failed sweep surfaces on the seam')
		assert.ok(await inner.loadPeerIdentity('628222.0'), 'the pin survives only because the enumeration cannot name it')
	})
}

test('fix2033 control: a lawful enumeration sweeps the pin with no seam', async () => {
	const { inner, seed } = await setup()
	await plantPin(inner, seed)
	const seams = []
	const lawful = new EngineSignalProvider(inner, { onStoreFailure: (err) => seams.push(err) })
	await lawful.reseedIdentity(seed)
	assert.equal(seams.length, 0)
	assert.equal(await inner.loadPeerIdentity('628222.0'), undefined, 'the old-era pin was swept')
})
