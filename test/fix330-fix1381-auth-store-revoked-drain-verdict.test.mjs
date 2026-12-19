// fix1381 (HB-1004 addendum 344): checkStoreShape judged the
// auth store's method slots on typeof alone — a revoked
// callable drainBackendWrites constructed fine, then its
// swallowed throw let clearAll resolve before the inner
// landing (records resurrected), and a revoked listForTrim
// silently disabled the cap trim. The slot verdicts now take
// the liveness probe: a dead callable is refused at
// construction like a non-function.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

const revokedFunction = () => {
	const revocable = Proxy.revocable(() => {}, {})
	revocable.revoke()
	return revocable.proxy
}

const codeOf = (fn) => {
	try {
		fn()
	} catch (err) {
		return err?.code
	}
	return undefined
}

const liveStore = () => {
	const inner = new MemoryAuthKeyValueStore()
	return {
		get: (...args) => inner.get(...args),
		set: (...args) => inner.set(...args),
		delete: (...args) => inner.delete(...args),
		list: (...args) => inner.list(...args)
	}
}

test('fix1381: a revoked drainBackendWrites is refused at construction', () => {
	const store = { ...liveStore(), drainBackendWrites: revokedFunction() }
	assert.equal(codeOf(() => makeAuthStateFromStore(store)), 'config/invalid-auth-store')
})

test('fix1381: a revoked listForTrim is refused at construction', () => {
	const store = { ...liveStore(), listForTrim: revokedFunction() }
	assert.equal(codeOf(() => makeAuthStateFromStore(store)), 'config/invalid-auth-store')
})

test('fix1381: revoked required methods and dispose are refused at construction', () => {
	assert.equal(codeOf(() => makeAuthStateFromStore({ ...liveStore(), get: revokedFunction() })), 'config/invalid-auth-store')
	assert.equal(codeOf(() => makeAuthStateFromStore({ ...liveStore(), dispose: revokedFunction() })), 'config/invalid-auth-store')
})

test('fix1381 control: live slots and absent optional slots construct and round-trip', async () => {
	const plain = makeAuthStateFromStore(liveStore())
	await plain.signalStore.saveRegistrationId(7)
	assert.equal(await plain.signalStore.loadRegistrationId(), 7)
	plain.dispose()

	const withLiveDrain = makeAuthStateFromStore({ ...liveStore(), drainBackendWrites: async () => {} })
	await withLiveDrain.signalStore.saveRegistrationId(9)
	assert.equal(await withLiveDrain.signalStore.loadRegistrationId(), 9)
	withLiveDrain.dispose()
})
