// fix310-1727-message-secret-zero-erased.test.mjs — HB-795
// addendum 124 (batch 3.1.0 item 58): the message-secret
// boundary judged only the 32-byte length, so an all-zero or
// erased-flash (0xff) secret — publicly derivable material
// every other 32-byte key boundary in the tree refuses via
// isZeroOrErasedFillBytes — was accepted by remember and
// returned by load as genuine.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const CHAT = '628111@s.whatsapp.net'

test('remember refuses a zero-filled secret', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore(), { operationTimeoutMs: 5000 })
	await assert.rejects(
		() => provider.rememberMessageSecret(CHAT, 'M1', new Uint8Array(32)),
		(err) => err.code === 'signal/invalid-record'
	)
})

test('remember refuses an erased-flash secret', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore(), { operationTimeoutMs: 5000 })
	await assert.rejects(
		() => provider.rememberMessageSecret(CHAT, 'M1', new Uint8Array(32).fill(0xff)),
		(err) => err.code === 'signal/invalid-record'
	)
})

test('load refuses a zero-filled secret from the store as corrupt', async () => {
	const store = new InMemorySignalStore()
	store.loadMessageSecret = async () => new Uint8Array(32)
	const provider = new EngineSignalProvider(store, { operationTimeoutMs: 5000 })
	await assert.rejects(
		() => provider.loadMessageSecret(CHAT, 'M1'),
		(err) => err.code === 'signal/corrupt-message-secret'
	)
})

test('load refuses an erased-flash secret from the store as corrupt', async () => {
	const store = new InMemorySignalStore()
	store.loadMessageSecret = async () => new Uint8Array(32).fill(0xff)
	const provider = new EngineSignalProvider(store, { operationTimeoutMs: 5000 })
	await assert.rejects(
		() => provider.loadMessageSecret(CHAT, 'M1'),
		(err) => err.code === 'signal/corrupt-message-secret'
	)
})

test('control: a genuine secret round-trips', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore(), { operationTimeoutMs: 5000 })
	const secret = new Uint8Array(32).fill(7)
	await provider.rememberMessageSecret(CHAT, 'M1', secret)
	assert.deepEqual(await provider.loadMessageSecret(CHAT, 'M1'), secret)
})
