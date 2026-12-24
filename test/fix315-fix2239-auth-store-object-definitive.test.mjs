// fix2239 (HB-1015 addendum 124): a lawful host store
// object carrying a definitive refusal field beside its
// get/set/delete/list methods was accepted and used to read
// records, though the backend declared itself failed. The
// store object is now judged at the head of checkStoreShape
// with the same config/invalid-auth-store verdict an
// error-only store already took. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

const lawfulStore = (extra = {}) => ({
	get: async () => undefined,
	set: async () => undefined,
	delete: async () => undefined,
	list: async () => [],
	...extra
})

const throwsInvalidStore = (store) =>
	assert.throws(() => makeAuthStateFromStore(store), (err) => err && err.code === 'config/invalid-auth-store')

test('fix2239 control: a lawful store object is accepted', () => {
	assert.ok(makeAuthStateFromStore(lawfulStore()))
	assert.ok(makeAuthStateFromStore(lawfulStore({ acknowledged: true, error: '' })))
})

test('fix2239: a definitive field beside lawful store methods refuses invalid-auth-store', () => {
	throwsInvalidStore(lawfulStore({ acknowledged: false }))
	throwsInvalidStore(lawfulStore({ error: 'store refused' }))
})

test('fix2239 contrast: an error-only store already refused invalid-auth-store', () => {
	throwsInvalidStore({ error: 'store refused' })
	throwsInvalidStore({})
})

test('fix2239: a throwing error getter on the store refuses instead of escaping raw', () => {
	const store = lawfulStore()
	Object.defineProperty(store, 'error', {
		get() {
			throw new Error('getter boom')
		}
	})
	throwsInvalidStore(store)
})
