// fix2010 (HB-1015 addendum 93): the four identity-material load
// slots answered a falsy primitive (0, '', NaN) into the absent
// branch, minting a replacement over the stored record. Only
// undefined or a non-array object record is lawful now. Offline.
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

for (const answer of [0, '', Number.NaN]) {
	test(`fix2010: a loadIdentity answer of ${String(answer)} refuses identity-failed, stored identity intact`, async () => {
		const inner = new InMemorySignalStore()
		const first = await new EngineSignalProvider(inner).identityKeyPair()
		let saves = 0
		const provider = new EngineSignalProvider(wrapStore(inner, {
			loadIdentity: async () => answer,
			saveIdentity: async () => { saves += 1 }
		}))
		await assert.rejects(provider.identityKeyPair(), (err) => err.code === 'signal/identity-failed')
		assert.equal(saves, 0, 'no replacement identity minted')
		assert.deepEqual(new Uint8Array((await inner.loadIdentity()).publicKey), new Uint8Array(first.publicKey))
	})
}

test('fix2010: a primitive loadSignedPreKey answer refuses store-failed', async () => {
	const inner = new InMemorySignalStore()
	await new EngineSignalProvider(inner).identityKeyPair()
	const provider = new EngineSignalProvider(wrapStore(inner, {
		loadSignedPreKey: async () => 0
	}))
	await assert.rejects(provider.identityKeyPair(), (err) => err.code === 'signal/store-failed')
})

test('fix2010: a primitive loadSenderKeyState answer refuses store-failed', async () => {
	const inner = new InMemorySignalStore()
	const provider = new EngineSignalProvider(wrapStore(inner, {
		loadSenderKeyState: async () => ''
	}))
	await assert.rejects(provider.createGroupSession('333@g.us'), (err) => err.code === 'signal/store-failed')
})

test('fix2010 control: an absent identity still bootstraps and persists', async () => {
	const inner = new InMemorySignalStore()
	const first = await new EngineSignalProvider(inner).identityKeyPair()
	const second = await new EngineSignalProvider(inner).identityKeyPair()
	assert.deepEqual(second.publicKey, first.publicKey)
})
