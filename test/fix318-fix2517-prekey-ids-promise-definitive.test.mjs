// fix2517 (HB-625 addendum 48): a lawful pre-key id
// enumeration inside a Promise carrying a definitive field
// was trusted as the store inventory and a bundle issued
// over it, because callSlot judged only the settled answer.
// The container is now judged too and refuses
// signal/store-failed like the definitive array. Fully
// offline.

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
	test(`fix2517: preKeyIds in a definitive ${label} Promise refuses store-failed`, async () => {
		const inner = new InMemorySignalStore()
		const provider = new EngineSignalProvider(wrapStore(inner, {
			preKeyIds: () => definitivePromise([], fields)
		}))
		await assert.rejects(provider.generatePreKeys(100, 1), (err) => err.code === 'signal/store-failed')
		assert.deepEqual(await inner.preKeyIds(), [], 'nothing generated over a refused enumeration')
	})
}

test('fix2517 control: a plain Promise enumeration still generates', async () => {
	const inner = new InMemorySignalStore()
	const provider = new EngineSignalProvider(wrapStore(inner, {
		preKeyIds: () => Promise.resolve([])
	}))
	assert.equal((await provider.generatePreKeys(100, 1)).length, 1)
})

test('fix2517 control: empty definitive fields on the Promise stay lawful', async () => {
	const inner = new InMemorySignalStore()
	const provider = new EngineSignalProvider(wrapStore(inner, {
		preKeyIds: () => definitivePromise([], { error: '', errors: [], acknowledged: true })
	}))
	assert.equal((await provider.generatePreKeys(100, 1)).length, 1)
})

test('fix2517 contrast: a definitive array keeps store-failed', async () => {
	const inner = new InMemorySignalStore()
	const provider = new EngineSignalProvider(wrapStore(inner, {
		preKeyIds: async () => Object.assign([], { error: 'store unavailable' })
	}))
	await assert.rejects(provider.generatePreKeys(100, 1), (err) => err.code === 'signal/store-failed')
})
