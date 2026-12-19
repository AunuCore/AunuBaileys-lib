// fix1520 — HB-1015 addendum 43: an adapter load
// issued before dispose() resolved its value into the
// torn-down auth state, where a load issued after
// dispose refuses closed. The load funnels now
// re-judge the latch after the backend settles.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeAuthStateFromStore, MemoryAuthKeyValueStore } from '../dist/esm/store/auth-state.js'

test('load in flight at dispose answers closed, not its value', async () => {
	const inner = new MemoryAuthKeyValueStore()
	let gate = null
	const backend = {
		get: (k) => (gate && k.endsWith('registration-id') ? gate.promise : inner.get(k)),
		set: (k, v) => inner.set(k, v),
		delete: (k) => inner.delete(k),
		list: (p) => inner.list(p)
	}
	const auth = makeAuthStateFromStore(backend)
	await auth.signalStore.saveRegistrationId(123)
	assert.equal(await auth.signalStore.loadRegistrationId(), 123)

	let release
	gate = { promise: new Promise((r) => { release = r }) }
	const loadP = auth.signalStore.loadRegistrationId()
	loadP.catch(() => {})
	auth.dispose()
	release('123')
	await assert.rejects(() => loadP, (err) => err?.code === 'auth-state/closed')

	// Control: a load started after dispose refuses the same way.
	await assert.rejects(() => auth.signalStore.loadRegistrationId(), (err) => err?.code === 'auth-state/closed')
})

test('list in flight at dispose answers closed, not its keys', async () => {
	const inner = new MemoryAuthKeyValueStore()
	let gate = null
	const backend = {
		get: (k) => inner.get(k),
		set: (k, v) => inner.set(k, v),
		delete: (k) => inner.delete(k),
		list: (p) => (gate ? gate.promise : inner.list(p))
	}
	const auth = makeAuthStateFromStore(backend)
	let release
	gate = { promise: new Promise((r) => { release = r }) }
	const listP = auth.signalStore.listIds('pre-key')
	listP.catch(() => {})
	auth.dispose()
	release([])
	await assert.rejects(() => listP, (err) => err?.code === 'auth-state/closed')
})
