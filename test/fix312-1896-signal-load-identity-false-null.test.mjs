// fix1896 (HB-1015 addendum 63): a loadIdentity answer of
// false/null read as absent (the absent answer is
// undefined), so the provider minted a new identity over
// the stored one and swept the old state as foreign. A
// false/null answer now rejects like a throw
// (signal/identity-failed); undefined stays absent.
// Fully offline.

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
	test(`fix1896: a loadIdentity answer of ${String(ack)} refuses identity-failed, stored identity intact`, async () => {
		const inner = new InMemorySignalStore()
		const first = await new EngineSignalProvider(inner).identityKeyPair()
		const provider = new EngineSignalProvider(wrapStore(inner, { loadIdentity: async () => ack }))
		await assert.rejects(provider.identityKeyPair(), (err) => err.code === 'signal/identity-failed')
		const stored = await inner.loadIdentity()
		assert.deepEqual(new Uint8Array(stored.publicKey), new Uint8Array(first.publicKey), 'the stored identity was not replaced')
	})
}

test('fix1896 control: an absent identity still bootstraps and persists', async () => {
	const inner = new InMemorySignalStore()
	const first = await new EngineSignalProvider(inner).identityKeyPair()
	const second = await new EngineSignalProvider(inner).identityKeyPair()
	assert.deepEqual(second.publicKey, first.publicKey)
})
