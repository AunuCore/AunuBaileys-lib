// fix1567-message-secret-expiry-ceiling.test.mjs — HB-974
// addendum 82 (batch 3.0.31 item 99): message-secret
// expiresAtMs accepted stamps up to MAX_SAFE_INTEGER while
// every other epoch-ms domain in the tree carries the
// year-2100 ceiling — a past-ceiling stamp retained the
// secret effectively forever. Provider, memory store and
// adapter now take the full epoch-ms domain.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeAuthStateFromStore, MemoryAuthKeyValueStore } from '../dist/esm/store/auth-state.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const SECRET = new Uint8Array(32).fill(7)
const CEILING = 4_102_444_800_000

const rejectsInvalidRecord = async (promise) => {
	await assert.rejects(promise, (err) => err && err.code === 'signal/invalid-record')
}

test('memory store refuses past-ceiling expiry', async () => {
	const store = new InMemorySignalStore()
	await rejectsInvalidRecord(store.saveMessageSecret('chat1', 'm3', SECRET, CEILING + 1))
	await rejectsInvalidRecord(store.saveMessageSecret('chat1', 'm4', SECRET, Number.MAX_SAFE_INTEGER))
	assert.equal(await store.loadMessageSecret('chat1', 'm3'), undefined)
})

test('provider refuses past-ceiling expiry', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	await rejectsInvalidRecord(provider.rememberMessageSecret('chat1', 'm3', SECRET, CEILING + 1))
	await rejectsInvalidRecord(provider.rememberMessageSecret('chat1', 'm4', SECRET, Number.MAX_SAFE_INTEGER))
})

test('adapter refuses past-ceiling expiry', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await assert.rejects(
		auth.signalStore.saveMessageSecret('chat1', 'm3', SECRET, CEILING + 1),
		(err) => err && err.code === 'auth-state/invalid-record'
	)
	auth.dispose()
})

test('control: the ceiling itself and past stamps keep their verdicts', async () => {
	const store = new InMemorySignalStore()
	await store.saveMessageSecret('chat1', 'm1', SECRET, CEILING)
	assert.deepEqual(await store.loadMessageSecret('chat1', 'm1'), SECRET)
	await store.saveMessageSecret('chat1', 'm2', SECRET, 1)
	assert.equal(await store.loadMessageSecret('chat1', 'm2'), undefined, 'a past stamp is dropped at load')
	await rejectsInvalidRecord(store.saveMessageSecret('chat1', 'm5', SECRET, 1.5))
})
