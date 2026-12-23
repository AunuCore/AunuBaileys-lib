// fix311-1755 — HB-795 addendum 125: an already-expired
// message secret was inserted and evicted a live secret at cap.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const CHAT = '628111@s.whatsapp.net'
const secret = (fill) => new Uint8Array(32).fill(fill)

test('store: expired save at cap evicts nothing and stores nothing', async () => {
	const store = new InMemorySignalStore()
	for (let i = 0; i < 10_000; i += 1) {
		await store.saveMessageSecret(CHAT, `m${i}`, secret(7))
	}
	await store.saveMessageSecret(CHAT, 'dead', secret(9), Date.now() - 1_000)
	assert.deepEqual(await store.loadMessageSecret(CHAT, 'm0'), secret(7), 'oldest live secret survives')
	assert.equal(await store.loadMessageSecret(CHAT, 'dead'), undefined)
	assert.equal(store.evictionCounts().messageSecret, 0)
})

test('provider: expired remember is a no-op that never reaches the store', async () => {
	const store = new InMemorySignalStore()
	let saves = 0
	const original = store.saveMessageSecret.bind(store)
	store.saveMessageSecret = async (...args) => {
		saves += 1
		return original(...args)
	}
	const provider = new EngineSignalProvider(store, { operationTimeoutMs: 5000 })
	await provider.rememberMessageSecret(CHAT, 'M1', secret(7), Date.now() - 1_000)
	assert.equal(saves, 0)
	assert.equal(await provider.loadMessageSecret(CHAT, 'M1'), undefined)
	// Control: a future expiry still saves.
	await provider.rememberMessageSecret(CHAT, 'M2', secret(8), Date.now() + 60_000)
	assert.equal(saves, 1)
	assert.deepEqual(await provider.loadMessageSecret(CHAT, 'M2'), secret(8))
})
