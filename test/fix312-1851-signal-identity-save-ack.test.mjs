// fix1851 (HB-1015 addendum 50): the adopted-store wrapper
// returned the save ack unjudged, so a host store answering
// false/null on saveIdentity bootstrapped an identity that
// never landed — a restart minted a different one. Write
// slots now judge the ack in callSlot: false/null rejects
// like a throw; void/object acks stay lawful. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

// A host store delegating to the memory store, with named
// slots overridden to answer a refusing ack without writing.
const wrapStore = (inner, overrides) => new Proxy(inner, {
	get(target, prop) {
		if (prop in overrides) return overrides[prop]
		const value = target[prop]
		return typeof value === 'function' ? value.bind(target) : value
	}
})

const bundleFor = async (provider) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signed = await provider.generateSignedPreKey(1)
	const preKeys = await provider.generatePreKeys(1, 1)
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: preKeys[0].keyId, publicKey: preKeys[0].keyPair.publicKey }
	}
}

for (const ack of [false, null]) {
	test(`fix1851: a saveIdentity ack of ${String(ack)} refuses the bootstrap`, async () => {
		const inner = new InMemorySignalStore()
		const provider = new EngineSignalProvider(wrapStore(inner, { saveIdentity: async () => ack }))
		await assert.rejects(provider.identityKeyPair(), (err) => err.code === 'signal/store-failed')
		assert.equal(await inner.loadIdentity(), undefined, 'nothing was stored')
	})
}

test('fix1851 control: a storing store bootstraps and a restart keeps the identity', async () => {
	const inner = new InMemorySignalStore()
	const first = await new EngineSignalProvider(inner).identityKeyPair()
	const second = await new EngineSignalProvider(inner).identityKeyPair()
	assert.deepEqual(second.publicKey, first.publicKey)
})
