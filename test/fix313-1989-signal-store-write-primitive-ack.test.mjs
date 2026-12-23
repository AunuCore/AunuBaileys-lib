// fix1989 (HB-1015 addendum 88): a write slot answering a
// primitive/array ack (0, '', 'ERR', true, NaN, []) without
// writing read as written on every store write surface. Only a
// void or non-array object ack is lawful now. Offline.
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

for (const ack of [0, '', 'ERR', true, Number.NaN, []]) {
	test(`fix1989: a saveIdentity ack of ${String(ack)} refuses store-failed, nothing stored`, async () => {
		const inner = new InMemorySignalStore()
		const provider = new EngineSignalProvider(wrapStore(inner, {
			saveIdentity: async () => ack
		}))
		await assert.rejects(provider.identityKeyPair(), (err) => err.code === 'signal/store-failed')
		assert.equal(await inner.loadIdentity(), undefined)
	})
}

test('fix1989: a primitive ack on another write slot refuses too', async () => {
	const inner = new InMemorySignalStore()
	const provider = new EngineSignalProvider(wrapStore(inner, {
		saveRegistrationId: async () => 0
	}))
	await assert.rejects(provider.registrationId(), (err) => err.code === 'signal/store-failed')
	assert.equal(await inner.loadRegistrationId(), undefined)
})

test('fix1989 control: a void ack bootstraps and persists', async () => {
	const inner = new InMemorySignalStore()
	const first = await new EngineSignalProvider(inner).identityKeyPair()
	const second = await new EngineSignalProvider(inner).identityKeyPair()
	assert.deepEqual(second.publicKey, first.publicKey)
})

test('fix1989 control: an object ack from a writing store is lawful', async () => {
	const inner = new InMemorySignalStore()
	const provider = new EngineSignalProvider(wrapStore(inner, {
		saveIdentity: async (identity) => {
			await inner.saveIdentity(identity)
			return { written: true }
		}
	}))
	const identity = await provider.identityKeyPair()
	assert.ok(identity.publicKey.length > 0)
	assert.ok(await inner.loadIdentity())
})
