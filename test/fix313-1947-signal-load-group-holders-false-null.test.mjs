// fix1947 (HB-1044 addendum 19): a loadGroupSenderKeyHolders
// answer of false/null is a definitive refusal, not a corrupt
// record — it used to rotate the chain and overwrite the stored
// baseline with an empty one. It now refuses store-failed;
// undefined stays absent and a corrupt record still heals. Offline.
import assert from 'node:assert/strict'
import test from 'node:test'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const GROUP = '120363123456789@g.us'
const wrapStore = (inner, overrides) => new Proxy(inner, {
	get(target, prop) {
		if (prop in overrides) return overrides[prop]
		const value = target[prop]
		return typeof value === 'function' ? value.bind(target) : value
	}
})

const setup = async () => {
	const inner = new InMemorySignalStore()
	const first = new EngineSignalProvider(inner)
	const { keyId } = await first.createGroupSession(GROUP)
	await first.saveGroupSenderKeyHolders(GROUP, { keyId, holders: ['628111.0'] })
	return { inner, keyId }
}

for (const answer of [false, null]) {
	test(`fix1947: load holders ${String(answer)} refuses, baseline and chain intact`, async () => {
		const { inner, keyId } = await setup()
		const provider = new EngineSignalProvider(wrapStore(inner, {
			loadGroupSenderKeyHolders: async () => answer
		}))
		await assert.rejects(provider.loadGroupSenderKeyHolders(GROUP), (err) => err.code === 'signal/store-failed')
		const stored = await inner.loadGroupSenderKeyHolders(GROUP)
		assert.equal(stored.keyId, keyId, 'no rotation')
		assert.deepEqual(stored.holders, ['628111.0'], 'baseline not overwritten')
	})
}

test('fix1947 control: a stored baseline loads', async () => {
	const { inner, keyId } = await setup()
	const loaded = await new EngineSignalProvider(inner).loadGroupSenderKeyHolders(GROUP)
	assert.equal(loaded.keyId, keyId)
	assert.deepEqual(loaded.holders, ['628111.0'])
})

test('fix1947 control: a corrupt stored record still heals by rotation', async () => {
	const { inner, keyId } = await setup()
	const provider = new EngineSignalProvider(wrapStore(inner, {
		loadGroupSenderKeyHolders: async () => ({ bogus: true })
	}))
	const healed = await provider.loadGroupSenderKeyHolders(GROUP)
	assert.notEqual(healed.keyId, keyId, 'the corrupt-slot heal rotated')
	assert.deepEqual(healed.holders, [])
})
