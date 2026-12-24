// fix2195 (HB-872 addendum 6): a fetchLatest answer carrying
// a lawful version array beside a definitive field on the
// array itself was adopted and persisted monotonically — a
// version from a refused read locking the storage floor.
// It now takes the version-invalid verdict, with no
// persist. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createVersionStore } from '../dist/esm/services/version-store.js'

const storeWithFetch = (fetched) => {
	let stored
	const storage = {
		read: async () => stored,
		write: async (text) => {
			stored = text
			return undefined
		}
	}
	return { store: createVersionStore({ storage, fetchLatest: async () => fetched }), stored: () => stored }
}

test('fix2195 control: a lawful fetched version still resolves and persists', async () => {
	const { store, stored } = storeWithFetch([2, 3000, 999])
	assert.deepEqual(await store.resolve(), [2, 3000, 999])
	assert.ok(stored() !== undefined)

	const emptyError = storeWithFetch(Object.assign([2, 3000, 999], { error: '' }))
	assert.deepEqual(await emptyError.store.resolve(), [2, 3000, 999])
})

test('fix2195: a definitive field on the fetched version array refuses version-invalid, unpersisted', async () => {
	for (const fetched of [
		Object.assign([2, 3000, 999], { error: 'fetch refused' }),
		Object.assign([2, 3000, 999], { acknowledged: false })
	]) {
		const { store, stored } = storeWithFetch(fetched)
		await assert.rejects(store.resolve(), (err) => err && err.code === 'runtime/version-invalid')
		assert.equal(stored(), undefined)
	}
})

test('fix2195 contrast: an error-only fetch answer already refused version-invalid', async () => {
	const { store, stored } = storeWithFetch({ error: 'fetch refused' })
	await assert.rejects(store.resolve(), (err) => err && err.code === 'runtime/version-invalid')
	assert.equal(stored(), undefined)
})
