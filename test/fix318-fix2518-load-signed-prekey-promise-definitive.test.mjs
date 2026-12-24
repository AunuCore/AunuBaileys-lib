// fix2518 (HB-1015 addendum 154): a lawful stored signed
// pre-key inside a Promise carrying a definitive field was
// returned as-is without re-mint, because callSlot judged
// only the settled answer. The container is now judged too
// and refuses signal/store-failed like the error-only
// record. Fully offline.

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

const SPELLINGS = [
	['error', { error: 'store unavailable' }],
	['errors', { errors: [{ message: 'store unavailable' }] }],
	['acknowledged-false', { acknowledged: false }]
]
const definitivePromise = (value, fields) => Object.assign(Promise.resolve(value), fields)

for (const [label, fields] of SPELLINGS) {
	test(`fix2518: loadSignedPreKey in a definitive ${label} Promise refuses store-failed`, async () => {
		const inner = new InMemorySignalStore()
		await new EngineSignalProvider(inner).identityKeyPair()
		const before = await inner.loadSignedPreKey()
		assert.ok(before, 'bootstrap stored a signed pre-key')
		const provider = new EngineSignalProvider(wrapStore(inner, {
			loadSignedPreKey: () => definitivePromise(before, fields)
		}))
		await assert.rejects(provider.identityKeyPair(), (err) => err.code === 'signal/store-failed')
		const after = await inner.loadSignedPreKey()
		assert.equal(after.keyId, before.keyId, 'no replacement signed pre-key was minted')
	})
}

test('fix2518 control: a plain Promise signed pre-key is served', async () => {
	const inner = new InMemorySignalStore()
	await new EngineSignalProvider(inner).identityKeyPair()
	const before = await inner.loadSignedPreKey()
	const provider = new EngineSignalProvider(wrapStore(inner, {
		loadSignedPreKey: () => Promise.resolve(before)
	}))
	await provider.identityKeyPair()
	assert.equal((await inner.loadSignedPreKey()).keyId, before.keyId)
})

test('fix2518 control: empty definitive fields on the Promise stay lawful', async () => {
	const inner = new InMemorySignalStore()
	await new EngineSignalProvider(inner).identityKeyPair()
	const before = await inner.loadSignedPreKey()
	const provider = new EngineSignalProvider(wrapStore(inner, {
		loadSignedPreKey: () => definitivePromise(before, { error: '', errors: [], acknowledged: true })
	}))
	await provider.identityKeyPair()
	assert.equal((await inner.loadSignedPreKey()).keyId, before.keyId)
})

test('fix2518 contrast: an error-only record keeps store-failed', async () => {
	const inner = new InMemorySignalStore()
	await new EngineSignalProvider(inner).identityKeyPair()
	const before = await inner.loadSignedPreKey()
	const provider = new EngineSignalProvider(wrapStore(inner, {
		loadSignedPreKey: async () => ({ error: 'store unavailable' })
	}))
	await assert.rejects(provider.identityKeyPair(), (err) => err.code === 'signal/store-failed')
	assert.equal((await inner.loadSignedPreKey()).keyId, before.keyId)
})
