// fix311-1784b — adapter mirror of fix1784 (HB-795
// addendum 127): the auth-state adapter's saveMessageSecret
// accepted zero/erased-flash fill secrets the provider and
// the in-memory store refuse, overwriting a healthy secret
// with material every later load path treats as corrupt.
// The adapter now refuses the fill before insert, exactly
// like the memory store. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

const rawStore = () => {
	const map = new Map()
	return {
		map,
		get: async (key) => map.get(key),
		set: async (key, value) => {
			map.set(key, value)
		},
		delete: async (key) => {
			map.delete(key)
		},
		list: async (prefix) => [...map.keys()].filter((key) => key.startsWith(prefix))
	}
}

const isInvalidRecord = (err) => err && err.code === 'auth-state/invalid-record'

test('fix1784b: adapter refuses zero and erased fills without overwriting a good secret', async () => {
	const backend = rawStore()
	const auth = makeAuthStateFromStore(backend)
	const good = new Uint8Array(32).fill(7)
	await auth.signalStore.saveMessageSecret('chat', 'M1', good)
	await assert.rejects(() => auth.signalStore.saveMessageSecret('chat', 'M1', new Uint8Array(32)), isInvalidRecord)
	await assert.rejects(() => auth.signalStore.saveMessageSecret('chat', 'M1', new Uint8Array(32).fill(0xff)), isInvalidRecord)
	assert.deepEqual(await auth.signalStore.loadMessageSecret('chat', 'M1'), good, 'the healthy secret is untouched')
	auth.dispose()
})

test('fix1784b: a refused fill under a fresh id stores nothing', async () => {
	const backend = rawStore()
	const auth = makeAuthStateFromStore(backend)
	await assert.rejects(() => auth.signalStore.saveMessageSecret('chat', 'M2', new Uint8Array(32)), isInvalidRecord)
	await assert.rejects(() => auth.signalStore.saveMessageSecret('chat', 'M3', new Uint8Array(32).fill(0xff)), isInvalidRecord)
	assert.equal(backend.map.has('default:message-secret:chat:M2'), false)
	assert.equal(backend.map.has('default:message-secret:chat:M3'), false)
	assert.equal(await auth.signalStore.loadMessageSecret('chat', 'M2'), undefined)
	auth.dispose()
})

test('fix1784b: a fill with a past expiry is refused, not treated as dead-on-arrival', async () => {
	const backend = rawStore()
	const auth = makeAuthStateFromStore(backend)
	const good = new Uint8Array(32).fill(7)
	await auth.signalStore.saveMessageSecret('chat', 'M1', good)
	// Mirroring the memory store's order (fill verdict before
	// the already-expired no-op): the refusal must not drop
	// the live record the way a past-expiry save would.
	await assert.rejects(() => auth.signalStore.saveMessageSecret('chat', 'M1', new Uint8Array(32), 1), isInvalidRecord)
	assert.deepEqual(await auth.signalStore.loadMessageSecret('chat', 'M1'), good)
	auth.dispose()
})

test('fix1784b control: a near-fill secret still saves and loads', async () => {
	const backend = rawStore()
	const auth = makeAuthStateFromStore(backend)
	const nearZero = new Uint8Array(32)
	nearZero[31] = 1
	await auth.signalStore.saveMessageSecret('chat', 'M4', nearZero)
	assert.deepEqual(await auth.signalStore.loadMessageSecret('chat', 'M4'), nearZero)
	auth.dispose()
})
