// fix2521 (HB-1044 addendum 26): a lawful group holders
// snapshot inside a Promise carrying a definitive field was
// accepted as the departure baseline, because callSlot
// judged only the settled answer. The container is now
// judged too and refuses signal/store-failed like the
// error-only record. Fully offline.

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

const SPELLINGS = [
	['error', { error: 'store unavailable' }],
	['errors', { errors: [{ message: 'store unavailable' }] }],
	['acknowledged-false', { acknowledged: false }]
]
const definitivePromise = (value, fields) => Object.assign(Promise.resolve(value), fields)

const setup = async () => {
	const inner = new InMemorySignalStore()
	const first = new EngineSignalProvider(inner)
	const { keyId } = await first.createGroupSession(GROUP)
	await first.saveGroupSenderKeyHolders(GROUP, { keyId, holders: ['628111.0'] })
	return { inner, keyId }
}

for (const [label, fields] of SPELLINGS) {
	test(`fix2521: load holders in a definitive ${label} Promise refuses store-failed`, async () => {
		const { inner, keyId } = await setup()
		const provider = new EngineSignalProvider(wrapStore(inner, {
			loadGroupSenderKeyHolders: () => definitivePromise({ keyId, holders: ['628111.0'] }, fields)
		}))
		await assert.rejects(provider.loadGroupSenderKeyHolders(GROUP), (err) => err.code === 'signal/store-failed')
		const stored = await inner.loadGroupSenderKeyHolders(GROUP)
		assert.equal(stored.keyId, keyId, 'no rotation')
		assert.deepEqual(stored.holders, ['628111.0'], 'baseline not overwritten')
	})
}

test('fix2521 control: a plain Promise baseline loads', async () => {
	const { inner, keyId } = await setup()
	const provider = new EngineSignalProvider(wrapStore(inner, {
		loadGroupSenderKeyHolders: () => Promise.resolve({ keyId, holders: ['628111.0'] })
	}))
	const loaded = await provider.loadGroupSenderKeyHolders(GROUP)
	assert.equal(loaded.keyId, keyId)
	assert.deepEqual(loaded.holders, ['628111.0'])
})

test('fix2521 control: empty definitive fields on the Promise stay lawful', async () => {
	const { inner, keyId } = await setup()
	const provider = new EngineSignalProvider(wrapStore(inner, {
		loadGroupSenderKeyHolders: () => definitivePromise({ keyId, holders: ['628111.0'] }, { error: '', errors: [], acknowledged: true })
	}))
	const loaded = await provider.loadGroupSenderKeyHolders(GROUP)
	assert.equal(loaded.keyId, keyId)
	assert.deepEqual(loaded.holders, ['628111.0'])
})

test('fix2521 contrast: an error-only record keeps store-failed', async () => {
	const { inner, keyId } = await setup()
	const provider = new EngineSignalProvider(wrapStore(inner, {
		loadGroupSenderKeyHolders: async () => ({ error: 'store unavailable' })
	}))
	await assert.rejects(provider.loadGroupSenderKeyHolders(GROUP), (err) => err.code === 'signal/store-failed')
	assert.equal((await inner.loadGroupSenderKeyHolders(GROUP)).keyId, keyId)
})
