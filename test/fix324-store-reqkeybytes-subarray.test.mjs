// fix324-store-reqkeybytes-subarray.test.mjs — Batch 3.0.24
// regression tests (group F, store/auth/migration):
// - HB-1004 add. 266: reqKeyBytes called the host view's own
//   subarray for the small-order check — a shadowed/species
//   subarray throwing on a genuine view escaped raw past the
//   save boundary instead of auth-state/invalid-record.
// - HB-1004 add. 271 (auth-state slice): a lying subarray
//   answering a genuine u-coordinate for intrinsically
//   small-order bytes passed the save check, and the load
//   side then refused the record as corrupt — a poisoned
//   slot. reqKeyBytes now judges (and returns) an intrinsic
//   copy, so both variants refuse at save.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/index.js'

const rejectsWithCode = async (promise, code) => {
	await assert.rejects(promise, (err) => {
		assert.ok(!(err instanceof TypeError), `expected a structured error, got raw TypeError: ${err.message}`)
		assert.equal(err.code, code)
		return true
	})
}

const genuinePin = async () => (await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()).publicKey

class ThrowingSubarrayKey extends Uint8Array {
	subarray() {
		throw new TypeError('subarray shadowed')
	}
}

test('HB-1004 add.266: a throwing subarray no longer escapes raw — the intrinsic bytes are judged', async () => {
	const pin = await genuinePin()
	const hostile = new ThrowingSubarrayKey(pin)
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	// The intrinsic bytes are the genuine pin, so the save
	// lands (pre-fix the shadowed subarray threw a raw
	// TypeError out of the save boundary).
	await auth.signalStore.savePeerIdentity('628222.1', hostile)
	assert.deepEqual([...(await auth.signalStore.loadPeerIdentity('628222.1'))], [...pin])
})

test('HB-1004 add.271: a lying subarray cannot smuggle a small-order pin past save', async () => {
	const genuine = await genuinePin()
	class LyingSubarrayKey extends Uint8Array {
		subarray() {
			return new Uint8Array(genuine).subarray(1, 33)
		}
	}
	// Intrinsically 0x05 || u=1 (small-order); the lying
	// subarray answers the genuine u-coordinate.
	const hostile = new LyingSubarrayKey(33)
	hostile[0] = 0x05
	hostile[1] = 0x01
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await rejectsWithCode(auth.signalStore.savePeerIdentity('628222.1', hostile), 'auth-state/invalid-record')
	assert.equal(await auth.signalStore.loadPeerIdentity('628222.1'), undefined, 'the poisoned record must never land')
})

test('HB-1004 add.266/271: control — a genuine pin still saves and loads', async () => {
	const pin = await genuinePin()
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await auth.signalStore.savePeerIdentity('628222.1', pin)
	assert.deepEqual([...(await auth.signalStore.loadPeerIdentity('628222.1'))], [...pin])
})

test('HB-1004 add.271: a plain small-order pin refuses at save (unchanged verdict)', async () => {
	const hostile = new Uint8Array(33)
	hostile[0] = 0x05
	hostile[1] = 0x01
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await rejectsWithCode(auth.signalStore.savePeerIdentity('628222.1', hostile), 'auth-state/invalid-record')
})
