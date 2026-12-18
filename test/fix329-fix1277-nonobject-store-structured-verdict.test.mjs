// fix1277 (HB-1004 addendum 340): makeAuthStateFromStore with
// a primitive store (null/string/number from an unfilled config
// slot) threw a raw WeakMap TypeError before checkStoreShape
// could return its structured config/invalid-auth-store
// verdict.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

const codeOf = (fn) => {
	try {
		fn()
		return 'constructed'
	} catch (err) {
		return err?.code ?? `${err?.constructor?.name}: ${String(err?.message).slice(0, 60)}`
	}
}

test('fix1277: a primitive store earns the structured config verdict', () => {
	for (const store of [null, undefined, 'x', 42, true]) {
		assert.equal(codeOf(() => makeAuthStateFromStore(store)), 'config/invalid-auth-store', `store=${String(store)}`)
	}
})

test('fix1277 control: an empty object keeps the same verdict; a real store constructs', async () => {
	assert.equal(codeOf(() => makeAuthStateFromStore({})), 'config/invalid-auth-store')
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await auth.signalStore.saveRegistrationId(7)
	assert.equal(await auth.signalStore.loadRegistrationId(), 7)
	auth.dispose()
})
