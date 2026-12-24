// fix2109 (HB-1044 addendum 22): a loadGroupSenderKeyHolders
// definitive record answer read as a corrupt snapshot,
// rotating the chain and overwriting the baseline with an
// empty one. It now refuses signal/store-failed like
// false/null; a corrupt record still heals. Fully offline.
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

const DEFINITIVE = [
	['acknowledged-false', { acknowledged: false }],
	['error-record', { error: 'disk full' }]
]

const setup = async () => {
	const inner = new InMemorySignalStore()
	const first = new EngineSignalProvider(inner)
	const { keyId } = await first.createGroupSession(GROUP)
	await first.saveGroupSenderKeyHolders(GROUP, { keyId, holders: ['628111.0'] })
	return { inner, keyId }
}

for (const [label, answer] of DEFINITIVE) {
	test(`fix2109: load holders ${label} record refuses, baseline and chain intact`, async () => {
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

test('fix2109 control: a stored baseline loads', async () => {
	const { inner, keyId } = await setup()
	const loaded = await new EngineSignalProvider(inner).loadGroupSenderKeyHolders(GROUP)
	assert.equal(loaded.keyId, keyId)
	assert.deepEqual(loaded.holders, ['628111.0'])
})

test('fix2109 control: a corrupt stored record still heals by rotation', async () => {
	const { inner, keyId } = await setup()
	const provider = new EngineSignalProvider(wrapStore(inner, {
		loadGroupSenderKeyHolders: async () => ({ bogus: true })
	}))
	const healed = await provider.loadGroupSenderKeyHolders(GROUP)
	assert.notEqual(healed.keyId, keyId, 'the corrupt-slot heal rotated')
	assert.deepEqual(healed.holders, [])
})
