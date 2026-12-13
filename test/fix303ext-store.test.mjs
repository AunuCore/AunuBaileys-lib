// FIX303-EXT regression tests — HB-725 (auth-state adapter eviction):
// - enforceCap could evict the record that was JUST saved: the
//   deterministic key order picks the smallest key, and a just-saved
//   session / sender-key state whose key sorts first was its own
//   victim, so a successful save silently lost the record.
// - A throw mid-eviction rejected the save even though the record
//   was already stored.
// - Adapter evictions were silent, unlike the in-memory signal
//   store's onEvict hook + evictionCounts surfacing.
// Fully offline, against the in-memory KV backend.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/index.js'

const bytes = (length, fill) => new Uint8Array(length).fill(fill)

const senderState = (fill) => ({
	keyId: 1,
	iteration: 0,
	chainKey: bytes(32, fill),
	// HB-625 add. 8: signing public keys are 33-byte prefixed keys.
	signingPublicKey: bytes(33, 0x05),
	skippedMessageKeys: []
})

const pad = (n) => `s${String(n).padStart(4, '0')}`

/** Fill the sender-key collection exactly to its 1000 cap via the adapter. */
const fillSenderKeysToCap = async (auth) => {
	for (let i = 1; i <= 1000; i++) {
		await auth.signalStore.saveSenderKeyState(pad(i), senderState(0x11))
	}
}

test('HB-725: a just-saved record that sorts first is NOT evicted by its own save', async () => {
	const evictions = []
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore(), { onEvict: (eviction) => evictions.push(eviction) })
	await fillSenderKeysToCap(auth)
	assert.equal(auth.evictionCounts().senderKey, 0, 'filling exactly to the cap evicts nothing')

	// 'a0000' sorts before every 'sNNNN' key, so the pre-fix
	// lexicographic eviction picked the just-saved record itself.
	await auth.signalStore.saveSenderKeyState('a0000', senderState(0x22))
	assert.ok(await auth.signalStore.loadSenderKeyState('a0000'), 'the just-saved record survives its own save')
	assert.equal(await auth.signalStore.loadSenderKeyState(pad(1)), undefined, 'the smallest pre-existing key is the victim instead')
	assert.ok(await auth.signalStore.loadSenderKeyState(pad(1000)), 'the largest key is untouched')
	assert.equal(auth.evictionCounts().senderKey, 1)
	assert.deepEqual(evictions, [{ kind: 'senderKey', key: `sender-key:${pad(1)}` }], 'the eviction is surfaced with kind + inner key')
})

test('HB-725: a just-saved pre-key with the smallest id is NOT evicted by its own save', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	// Seed the collection over its 10000 cap directly through the
	// backend, then save the smallest id through the adapter.
	const store = auth.store
	for (let i = 2; i <= 10001; i++) {
		await store.set(`default:pre-key:${i}`, '{}')
	}

	// HB-625 addendum 19: saves prove pair consistency.
	const genuinePair725 = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	await auth.signalStore.savePreKey({ keyId: 1, keyPair: genuinePair725 })
	assert.ok(await auth.signalStore.loadPreKey(1), 'the just-saved smallest pre-key survives')
	assert.equal(auth.evictionCounts().preKey, 1, 'exactly one older key was evicted to make room')
})

test('HB-725: an eviction failure does not fail a save whose record is already stored', async () => {
	class DeleteFailsStore extends MemoryAuthKeyValueStore {
		async delete() {
			throw new Error('backend delete is down')
		}
	}

	const store = new DeleteFailsStore()
	// Pre-fill over the sender-key cap directly through the backend.
	for (let i = 1; i <= 1001; i++) {
		await store.set(`default:sender-key:${pad(i)}`, '{}')
	}

	const auth = makeAuthStateFromStore(store)
	// Pre-fix this rejected: enforceCap's first delete threw and the
	// rejection propagated out of saveSenderKeyState.
	await auth.signalStore.saveSenderKeyState('zz-new', senderState(0x33))
	assert.ok(await auth.signalStore.loadSenderKeyState('zz-new'), 'the saved record is loadable despite the failed eviction')
})

test('HB-725: a throwing onEvict hook does not break the save, and the count still records it', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore(), {
		onEvict: () => {
			throw new Error('host hook blew up')
		}
	})
	await fillSenderKeysToCap(auth)
	await auth.signalStore.saveSenderKeyState('zz-last', senderState(0x44))
	assert.ok(await auth.signalStore.loadSenderKeyState('zz-last'))
	assert.equal(auth.evictionCounts().senderKey, 1)
})

test('HB-725: a non-function onEvict option is a structured config error', () => {
	assert.throws(
		() => makeAuthStateFromStore(new MemoryAuthKeyValueStore(), { onEvict: 'nope' }),
		(err) => err.code === 'config/invalid-eviction-hook'
	)
})
