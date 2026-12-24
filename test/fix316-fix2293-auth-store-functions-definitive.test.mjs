// fix2293 (HB-1015 addendum 130): a lawful host store
// whose adapter functions (get/set/delete/list/listForTrim/
// dispose/drainBackendWrites) or whose onEvict hook carried
// a definitive refusal field was accepted and bound, though
// the function declared itself failed; the store object was
// already judged (fix2239), its functions were not. Each
// function is now judged in the snapshot with the same
// config verdict a non-function already took. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

const lawfulStore = () => ({
	get: async () => undefined,
	set: async () => undefined,
	delete: async () => undefined,
	list: async () => [],
	listForTrim: async () => ({ keys: [], acceptedTotal: 0, truncated: false }),
	dispose: async () => undefined,
	drainBackendWrites: async () => undefined
})

const METHOD_NAMES = ['get', 'set', 'delete', 'list', 'listForTrim', 'dispose', 'drainBackendWrites']

const throwsInvalidStore = (store, options) =>
	assert.throws(() => makeAuthStateFromStore(store, options), (err) => err && err.code === 'config/invalid-auth-store')

const throwsInvalidHook = (store, options) =>
	assert.throws(
		() => makeAuthStateFromStore(store, options),
		(err) => err && err.code === 'config/invalid-eviction-hook'
	)

test('fix2293 control: lawful store functions and onEvict are accepted', () => {
	const store = lawfulStore()
	for (const name of METHOD_NAMES) {
		store[name].acknowledged = true
		store[name].error = ''
	}
	const onEvict = () => {}
	onEvict.acknowledged = true
	onEvict.error = ''
	assert.ok(makeAuthStateFromStore(store, { onEvict }))
})

test('fix2293: a definitive field on any store adapter function refuses invalid-auth-store', () => {
	for (const name of METHOD_NAMES) {
		const byError = lawfulStore()
		byError[name].error = 'function refused'
		throwsInvalidStore(byError)
		const byAck = lawfulStore()
		byAck[name].acknowledged = false
		throwsInvalidStore(byAck)
	}
})

test('fix2293: a definitive field on onEvict refuses invalid-eviction-hook', () => {
	const byError = () => {}
	byError.error = 'hook refused'
	throwsInvalidHook(lawfulStore(), { onEvict: byError })
	const byAck = () => {}
	byAck.acknowledged = false
	throwsInvalidHook(lawfulStore(), { onEvict: byAck })
})

test('fix2293 contrast: a non-function method or hook already refused the same verdicts', () => {
	const store = lawfulStore()
	store.get = { error: 'function refused' }
	throwsInvalidStore(store)
	throwsInvalidHook(lawfulStore(), { onEvict: { error: 'hook refused' } })
})

test('fix2293: a throwing error getter on a store function or onEvict refuses instead of escaping raw', () => {
	const store = lawfulStore()
	Object.defineProperty(store.get, 'error', {
		get() {
			throw new Error('getter boom')
		}
	})
	throwsInvalidStore(store)

	const onEvict = () => {}
	Object.defineProperty(onEvict, 'error', {
		get() {
			throw new Error('getter boom')
		}
	})
	throwsInvalidHook(lawfulStore(), { onEvict })
})
