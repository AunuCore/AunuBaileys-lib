// fix1489-message-secret-expiry-store.test.mjs — HB-795
// addendum 107 (batch 3.0.31 item 21): message-secret expiry
// was dropped at two store boundaries — the provider's
// adopted-store wrapper never forwarded expiresAtMs, and the
// auth-state adapter neither stored nor enforced it. The
// wrapper now forwards it and the adapter persists + enforces
// it like the memory store.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeAuthStateFromStore, MemoryAuthKeyValueStore } from '../dist/esm/store/auth-state.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const CHAT = '628111@s.whatsapp.net'
const SECRET = new Uint8Array(32).fill(7)
const PAST = 1_000

test('provider over the memory store enforces expiry', async () => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	await provider.rememberMessageSecret(CHAT, 'M1', SECRET, PAST)
	assert.equal(await provider.loadMessageSecret(CHAT, 'M1'), undefined)
	assert.equal(await store.loadMessageSecret(CHAT, 'M1'), undefined)
})

test('the auth-state adapter stores and enforces expiry', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await auth.signalStore.saveMessageSecret(CHAT, 'M1', SECRET, PAST)
	assert.equal(await auth.signalStore.loadMessageSecret(CHAT, 'M1'), undefined)
	const future = Date.now() + 3_600_000
	await auth.signalStore.saveMessageSecret(CHAT, 'M2', SECRET, future)
	assert.deepEqual(await auth.signalStore.loadMessageSecret(CHAT, 'M2'), SECRET)
	auth.dispose()
})

test('provider over the adapter enforces expiry (production wiring)', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	const provider = new EngineSignalProvider(auth.signalStore)
	await provider.rememberMessageSecret(CHAT, 'M2', SECRET, PAST)
	assert.equal(await provider.loadMessageSecret(CHAT, 'M2'), undefined)
	auth.dispose()
})

test('control: a secret without expiry is retained; an expired adapter record is dropped', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const auth = makeAuthStateFromStore(backend)
	await auth.signalStore.saveMessageSecret(CHAT, 'M1', SECRET)
	assert.deepEqual(await auth.signalStore.loadMessageSecret(CHAT, 'M1'), SECRET)
	await auth.signalStore.saveMessageSecret(CHAT, 'M2', SECRET, PAST)
	assert.equal(await auth.signalStore.loadMessageSecret(CHAT, 'M2'), undefined)
	assert.equal(await backend.get(`auth:message-secret:${CHAT}:M2`), undefined, 'the expired record is removed, not just hidden')
	auth.dispose()
})
