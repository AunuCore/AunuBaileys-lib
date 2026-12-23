// fix1852 (HB-1015 addendum 51): pre-key minting rode the
// unjudged callSlot ack, so a store answering false/null on
// savePreKey/saveSignedPreKey published bundle keys whose
// private halves never landed. The write ack is judged in
// callSlot (fix1851 root). Fully offline.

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
	test(`fix1852: a savePreKey ack of ${String(ack)} refuses the mint`, async () => {
		const inner = new InMemorySignalStore()
		const provider = new EngineSignalProvider(wrapStore(inner, { savePreKey: async () => ack }))
		await assert.rejects(provider.generatePreKeys(1, 2), (err) => err.code === 'signal/store-failed')
	})

	test(`fix1852: a saveSignedPreKey ack of ${String(ack)} refuses the mint`, async () => {
		const inner = new InMemorySignalStore()
		const provider = new EngineSignalProvider(wrapStore(inner, { saveSignedPreKey: async () => ack }))
		await assert.rejects(provider.generateSignedPreKey(1), (err) => err.code === 'signal/store-failed')
	})
}

test('fix1852 control: minted pre-keys land in a storing store', async () => {
	const inner = new InMemorySignalStore()
	const provider = new EngineSignalProvider(inner)
	const preKeys = await provider.generatePreKeys(1, 2)
	assert.equal(preKeys.length, 2)
	for (const preKey of preKeys) {
		assert.ok(await inner.loadPreKey(preKey.keyId), 'the minted private key is stored')
	}
	const signed = await provider.generateSignedPreKey(1)
	assert.ok(await inner.loadSignedPreKey(signed.keyId))
})
