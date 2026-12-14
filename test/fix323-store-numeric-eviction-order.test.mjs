// fix323-store-numeric-eviction-order.test.mjs — Batch 3.0.23
// regression tests (group F1, store/auth):
// - HB-1046 add. 5: numeric collections (pre-keys, signed
//   pre-keys) evicted by write/insertion order, so a bulk
//   save that wrote the current signed pre-key (highest id)
//   before lower ids evicted that current key first — while
//   the adapter after a restart trimmed by id. Both stores
//   now evict ascending id first (the just-saved key stays
//   protected), so the current key survives any save order.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/index.js'

const pair = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
const preKey = (keyId) => ({ keyId, keyPair: { publicKey: pair.publicKey, privateKey: pair.privateKey } })
const signedPreKey = (keyId) => ({ ...preKey(keyId), signature: new Uint8Array(64).fill(7) })

test('HB-1046 add.5: memory store keeps the current signed pre-key through an unordered bulk save', async () => {
	const store = new InMemorySignalStore()
	await store.saveSignedPreKey(signedPreKey(5000))
	for (let id = 1; id <= 1000; id += 1) {
		await store.saveSignedPreKey(signedPreKey(id))
	}

	const current = await store.loadSignedPreKey()
	assert.equal(current?.keyId, 5000, 'the highest id stays current')
	const ids = await store.signedPreKeyIds()
	assert.equal(ids.length, 1000)
	assert.ok(ids.includes(5000), 'the current key was not evicted')
	assert.ok(!ids.includes(1), 'the smallest id is the victim')
})

test('HB-1046 add.5: memory store ascending control evicts the smallest id', async () => {
	const store = new InMemorySignalStore()
	for (let id = 1; id <= 1000; id += 1) {
		await store.saveSignedPreKey(signedPreKey(id))
	}

	await store.saveSignedPreKey(signedPreKey(5000))
	const current = await store.loadSignedPreKey()
	assert.equal(current?.keyId, 5000)
	const ids = await store.signedPreKeyIds()
	assert.ok(!ids.includes(1), 'the smallest id is the victim')
	assert.ok(ids.includes(2))
})

test('HB-1046 add.5: memory store pre-key eviction follows id order, not insertion order', async () => {
	const store = new InMemorySignalStore()
	for (let id = 10001; id >= 1; id -= 1) {
		await store.savePreKey(preKey(id))
	}

	assert.ok(await store.loadPreKey(10001), 'the highest id survives a descending bulk save')
	assert.equal(await store.loadPreKey(2), undefined, 'the smallest unprotected id is the victim')
	assert.ok(await store.loadPreKey(1), 'the just-saved key is never its own victim')
	assert.equal((await store.preKeyIds()).length, 10000)
})

test('HB-1046 add.5: adapter keeps the current signed pre-key through an unordered bulk save', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const auth = makeAuthStateFromStore(backend)
	await auth.signalStore.saveSignedPreKey(signedPreKey(5000))
	for (let id = 1; id <= 1000; id += 1) {
		await auth.signalStore.saveSignedPreKey(signedPreKey(id))
	}

	const current = await auth.signalStore.loadSignedPreKey()
	assert.equal(current?.keyId, 5000, 'the highest id stays current')
	const ids = await auth.signalStore.signedPreKeyIds()
	assert.equal(ids.length, 1000)
	assert.ok(ids.includes(5000), 'the current key was not evicted')
	assert.ok(!ids.includes(1), 'the smallest id is the victim')

	// A fresh instance over the same backend (the restart
	// shape) trims by the same id order.
	const restarted = makeAuthStateFromStore(backend)
	await restarted.signalStore.saveSignedPreKey(signedPreKey(6000))
	const afterRestart = await restarted.signalStore.signedPreKeyIds()
	assert.ok(afterRestart.includes(5000), 'the previous current survives the restart trim')
	assert.ok(!afterRestart.includes(2), 'the next-smallest id is the restart victim')
	assert.equal((await restarted.signalStore.loadSignedPreKey())?.keyId, 6000)
})

test('HB-1046 add.5: adapter pre-key victim is the smallest id, not the oldest-written baseline key', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const encoded = (keyId) =>
		JSON.stringify({
			keyId,
			public: Buffer.from(pair.publicKey).toString('base64'),
			private: Buffer.from(pair.privateKey).toString('base64')
		})
	for (let id = 200; id <= 10198; id += 1) {
		await backend.set(`default:pre-key:${id}`, encoded(id))
	}

	const auth = makeAuthStateFromStore(backend)
	await auth.signalStore.savePreKey(preKey(150))
	await auth.signalStore.savePreKey(preKey(100))

	assert.equal(await auth.signalStore.loadPreKey(150), undefined, 'the smallest unprotected id is the victim')
	assert.ok(await auth.signalStore.loadPreKey(200), 'a baseline key with a larger id survives')
	assert.ok(await auth.signalStore.loadPreKey(100), 'the just-saved key is protected')
})
