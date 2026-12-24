// fix2515 (HB-1015 addendum 152): a lawful stored identity
// inside a Promise carrying a definitive field was accepted
// as our identity, because callSlot judged only the settled
// answer, never the Promise container. The container is now
// judged too and refuses signal/identity-failed like the
// error-only record. Fully offline.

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
	test(`fix2515: loadIdentity in a definitive ${label} Promise refuses identity-failed`, async () => {
		const inner = new InMemorySignalStore()
		const first = await new EngineSignalProvider(inner).identityKeyPair()
		const stored = await inner.loadIdentity()
		const provider = new EngineSignalProvider(wrapStore(inner, {
			loadIdentity: () => definitivePromise(stored, fields)
		}))
		await assert.rejects(provider.identityKeyPair(), (err) => err.code === 'signal/identity-failed')
		const after = await inner.loadIdentity()
		assert.deepEqual(new Uint8Array(after.publicKey), new Uint8Array(first.publicKey), 'stored identity intact')
	})
}

test('fix2515 control: a plain Promise identity is served', async () => {
	const inner = new InMemorySignalStore()
	const first = await new EngineSignalProvider(inner).identityKeyPair()
	const stored = await inner.loadIdentity()
	const provider = new EngineSignalProvider(wrapStore(inner, {
		loadIdentity: () => Promise.resolve(stored)
	}))
	assert.deepEqual((await provider.identityKeyPair()).publicKey, first.publicKey)
})

test('fix2515 control: empty definitive fields on the Promise stay lawful', async () => {
	const inner = new InMemorySignalStore()
	const first = await new EngineSignalProvider(inner).identityKeyPair()
	const stored = await inner.loadIdentity()
	const provider = new EngineSignalProvider(wrapStore(inner, {
		loadIdentity: () => definitivePromise(stored, { error: '', errors: [], acknowledged: true })
	}))
	assert.deepEqual((await provider.identityKeyPair()).publicKey, first.publicKey)
})

test('fix2515 contrast: an error-only record keeps identity-failed', async () => {
	const inner = new InMemorySignalStore()
	await new EngineSignalProvider(inner).identityKeyPair()
	const provider = new EngineSignalProvider(wrapStore(inner, {
		loadIdentity: async () => ({ error: 'store unavailable' })
	}))
	await assert.rejects(provider.identityKeyPair(), (err) => err.code === 'signal/identity-failed')
})
