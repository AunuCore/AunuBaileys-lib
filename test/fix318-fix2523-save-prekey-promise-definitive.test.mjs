// fix2523 (HB-1015 addendum 155): a savePreKey write ack
// inside a Promise carrying a definitive field read as
// stored and the pre-keys were handed out over private keys
// the store declared failed to write, because callSlot
// judged only the settled ack. The container is now judged
// too and refuses signal/store-failed like the error-only
// ack record. Fully offline.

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
	test(`fix2523: a savePreKey ack in a definitive ${label} Promise refuses, nothing handed out`, async () => {
		const inner = new InMemorySignalStore()
		const provider = new EngineSignalProvider(wrapStore(inner, {
			savePreKey: () => definitivePromise(undefined, fields)
		}))
		await assert.rejects(provider.generatePreKeys(50, 2), (err) => err.code === 'signal/store-failed')
		assert.deepEqual(await inner.preKeyIds(), [], 'no private key landed')
	})
}

test('fix2523 control: a plain Promise write ack stores the pre-keys', async () => {
	const inner = new InMemorySignalStore()
	const provider = new EngineSignalProvider(wrapStore(inner, {
		savePreKey: (record) => inner.savePreKey(record)
	}))
	const handedOut = await provider.generatePreKeys(50, 2)
	assert.equal(handedOut.length, 2)
	const storedIds = await inner.preKeyIds()
	for (const record of handedOut) assert.ok(storedIds.includes(record.keyId), 'handed-out key stored')
})

test('fix2523 control: empty definitive fields on the Promise stay lawful', async () => {
	const inner = new InMemorySignalStore()
	const provider = new EngineSignalProvider(wrapStore(inner, {
		savePreKey: async (record) => {
			await inner.savePreKey(record)
			return undefined
		}
	}))
	// The empty-field container itself is exercised through a
	// storing slot that answers it directly.
	const answering = new EngineSignalProvider(wrapStore(inner, {
		savePreKey: (record) => {
			void inner.savePreKey(record)
			return definitivePromise(undefined, { error: '', errors: [], acknowledged: true })
		}
	}))
	assert.equal((await answering.generatePreKeys(60, 1)).length, 1)
	assert.equal((await provider.generatePreKeys(50, 1)).length, 1)
})

test('fix2523 contrast: an error-only ack record keeps store-failed', async () => {
	const inner = new InMemorySignalStore()
	const provider = new EngineSignalProvider(wrapStore(inner, {
		savePreKey: async () => ({ error: 'store unavailable' })
	}))
	await assert.rejects(provider.generatePreKeys(50, 2), (err) => err.code === 'signal/store-failed')
	assert.deepEqual(await inner.preKeyIds(), [])
})
