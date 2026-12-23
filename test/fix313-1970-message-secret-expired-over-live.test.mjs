// fix1970 (HB-795 addendum 143): an already-expired re-remember
// over a live message secret resolved as dead-on-arrival while the
// live record stayed loadable past the intended expiry. The
// expired save now drops the record below it, in the memory store
// and through the provider. Offline.
import assert from 'node:assert/strict'
import test from 'node:test'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const CHAT = '628111@s.whatsapp.net'
const secret = (fill) => new Uint8Array(32).fill(fill)
const past = () => Date.now() - 1000
const future = () => Date.now() + 60000

test('fix1970 store: an expired overwrite drops the live record', async () => {
	const store = new InMemorySignalStore()
	await store.saveMessageSecret(CHAT, 'M1', secret(7))
	await store.saveMessageSecret(CHAT, 'M1', secret(9), past())
	assert.equal(await store.loadMessageSecret(CHAT, 'M1'), undefined)
})

test('fix1970 provider: an expired re-remember drops the live record', async () => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	await provider.rememberMessageSecret(CHAT, 'M1', secret(7))
	await provider.rememberMessageSecret(CHAT, 'M2', secret(8), future())
	await provider.rememberMessageSecret(CHAT, 'M1', secret(9), past())
	assert.equal(await provider.loadMessageSecret(CHAT, 'M1'), undefined)
	assert.deepEqual(await provider.loadMessageSecret(CHAT, 'M2'), secret(8), 'a sibling live secret survives')
})

test('fix1970 control: an expired save on a fresh id stores nothing and evicts nothing', async () => {
	const store = new InMemorySignalStore()
	await store.saveMessageSecret(CHAT, 'M1', secret(7))
	await store.saveMessageSecret(CHAT, 'dead', secret(9), past())
	assert.equal(await store.loadMessageSecret(CHAT, 'dead'), undefined)
	assert.deepEqual(await store.loadMessageSecret(CHAT, 'M1'), secret(7))
	assert.equal(store.evictionCounts().messageSecret, 0)
})

test('fix1970 control: a future-expiry overwrite still replaces the record', async () => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	await provider.rememberMessageSecret(CHAT, 'M1', secret(7))
	await provider.rememberMessageSecret(CHAT, 'M1', secret(9), future())
	assert.deepEqual(await provider.loadMessageSecret(CHAT, 'M1'), secret(9))
})
