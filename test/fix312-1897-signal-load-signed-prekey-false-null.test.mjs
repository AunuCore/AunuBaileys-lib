// fix1897 (HB-1015 addendum 64): a loadSignedPreKey answer
// of false/null read as absent (the absent answer is
// undefined), so bootstrap minted a replacement signed
// pre-key over the published one. A false/null answer now
// rejects like a throw (signal/store-failed) at the store
// wrapper, covering bootstrap and the engine adapter;
// undefined stays absent. Fully offline.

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

for (const ack of [false, null]) {
	test(`fix1897: a loadSignedPreKey answer of ${String(ack)} refuses store-failed, stored key intact`, async () => {
		const inner = new InMemorySignalStore()
		await new EngineSignalProvider(inner).identityKeyPair()
		const before = await inner.loadSignedPreKey()
		assert.ok(before, 'bootstrap stored a signed pre-key')
		const provider = new EngineSignalProvider(wrapStore(inner, { loadSignedPreKey: async () => ack }))
		await assert.rejects(provider.identityKeyPair(), (err) => err.code === 'signal/store-failed')
		const after = await inner.loadSignedPreKey()
		assert.equal(after.keyId, before.keyId, 'no replacement signed pre-key was minted')
	})
}

test('fix1897 control: a stored signed pre-key survives a restart unchanged', async () => {
	const inner = new InMemorySignalStore()
	await new EngineSignalProvider(inner).identityKeyPair()
	const before = await inner.loadSignedPreKey()
	await new EngineSignalProvider(inner).identityKeyPair()
	const after = await inner.loadSignedPreKey()
	assert.equal(after.keyId, before.keyId)
})
