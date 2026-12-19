// fix1521 — HB-1015 addendum 44: listIds with an
// unrecognised type fell through the switch and
// answered undefined silently in both signal stores —
// on the adapter even after dispose, whose valid
// types refuse closed. The type now refuses
// structured, and the adapter judges its latch first.

import assert from 'node:assert/strict'
import test from 'node:test'

import { InMemorySignalStore } from '../dist/esm/signal/memory-store.js'
import { makeAuthStateFromStore, MemoryAuthKeyValueStore } from '../dist/esm/store/auth-state.js'

test('adapter listIds refuses an unknown type structured', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	try {
		assert.deepEqual(await auth.signalStore.listIds('pre-key'), [])
		await assert.rejects(() => auth.signalStore.listIds('bogus'), (err) => err?.code === 'auth-state/invalid-key-type')
	} finally {
		auth.dispose()
	}
})

test('disposed adapter answers closed even for an unknown type', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	auth.dispose()
	await assert.rejects(() => auth.signalStore.listIds('bogus'), (err) => err?.code === 'auth-state/closed')
	await assert.rejects(() => auth.signalStore.listIds('pre-key'), (err) => err?.code === 'auth-state/closed')
})

test('memory store listIds refuses an unknown type structured', async () => {
	const store = new InMemorySignalStore()
	assert.deepEqual(await store.listIds('pre-key'), [])
	await assert.rejects(() => store.listIds('bogus'), (err) => err?.code === 'signal/invalid-key-type')
})
