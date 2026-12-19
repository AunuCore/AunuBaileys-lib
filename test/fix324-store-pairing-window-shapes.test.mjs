// fix324-store-pairing-window-shapes.test.mjs — Batch 3.0.24
// regression tests (group F, store/auth/migration):
// - HB-732 add. 3: a pairing window {attempts: 1,
//   windowStartedAt: 0} exempted itself from the monotonic
//   guard (keyed on a non-zero start), overwrote a live
//   spent window, and refunded the pairing budget.
// - HB-732 add. 4: {attempts: 0, windowStartedAt: T} did the
//   same through the same-window lower-count branch. Both
//   incoherent shapes now refuse at save (adapter + memory
//   creds store) and read as corrupt at load; {0, 0} stays
//   the legal cleared state.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MemoryCredsStore } from '../dist/esm/kernel/session/index.js'
import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/index.js'

const rejectsWithCode = async (promise, code) => {
	await assert.rejects(promise, (err) => {
		assert.ok(!(err instanceof TypeError), `expected a structured error, got raw TypeError: ${err.message}`)
		assert.equal(err.code, code)
		return true
	})
}

const T = Date.now() - 60_000

test('HB-732 add.3: {attempts>0, start:0} refuses and the live window survives (adapter)', async () => {
	// HB-907 addendum 5 (batch 3.0.31) superseded the add.3
	// refusal: an epoch-start window is coherent (a clock
	// reading exactly 0 stamps it) and the monotonic guard
	// judges it the oldest real start, so it still cannot
	// refund a live window — it simply loses instead of
	// refusing.
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await auth.credsStore.savePairingWindow({ attempts: 3, windowStartedAt: T })
	await auth.credsStore.savePairingWindow({ attempts: 1, windowStartedAt: 0 })
	assert.deepEqual(await auth.credsStore.loadPairingWindow(), { attempts: 3, windowStartedAt: T })
	// With no live window the epoch-start shape persists.
	const fresh = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await fresh.credsStore.savePairingWindow({ attempts: 1, windowStartedAt: 0 })
	assert.deepEqual(await fresh.credsStore.loadPairingWindow(), { attempts: 1, windowStartedAt: 0 })
})

test('HB-732 add.4: {attempts:0, start>0} refuses and the live window survives (adapter)', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await auth.credsStore.savePairingWindow({ attempts: 3, windowStartedAt: T })
	await rejectsWithCode(auth.credsStore.savePairingWindow({ attempts: 0, windowStartedAt: T }), 'auth-state/invalid-pairing-window')
	assert.deepEqual(await auth.credsStore.loadPairingWindow(), { attempts: 3, windowStartedAt: T })
})

test('HB-732 add.3/4: the cleared state {0,0} still saves and loads (adapter)', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await auth.credsStore.savePairingWindow({ attempts: 3, windowStartedAt: T })
	await auth.credsStore.savePairingWindow({ attempts: 0, windowStartedAt: 0 })
	assert.deepEqual(await auth.credsStore.loadPairingWindow(), { attempts: 0, windowStartedAt: 0 })
})

test('HB-732 add.3/4: incoherent stored windows read as corrupt-record (adapter)', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const auth = makeAuthStateFromStore(backend)
	// HB-907 addendum 5: the epoch-start shape reads back as
	// the coherent window it is.
	await backend.set('default:pairing-window', JSON.stringify({ attempts: 1, windowStartedAt: 0 }))
	assert.deepEqual(await auth.credsStore.loadPairingWindow(), { attempts: 1, windowStartedAt: 0 })
	await backend.set('default:pairing-window', JSON.stringify({ attempts: 0, windowStartedAt: T }))
	await rejectsWithCode(auth.credsStore.loadPairingWindow(), 'auth-state/corrupt-record')
	// A coherent save overwrites the corrupt record (recovery).
	await auth.credsStore.savePairingWindow({ attempts: 1, windowStartedAt: T })
	assert.deepEqual(await auth.credsStore.loadPairingWindow(), { attempts: 1, windowStartedAt: T })
})

test('HB-732 add.3/4: the memory creds store refuses the same shapes', async () => {
	const store = new MemoryCredsStore()
	await store.savePairingWindow({ attempts: 3, windowStartedAt: T })
	// HB-907 addendum 5: the epoch-start shape loses to the
	// live window instead of refusing.
	await store.savePairingWindow({ attempts: 1, windowStartedAt: 0 })
	assert.deepEqual(await store.loadPairingWindow(), { attempts: 3, windowStartedAt: T })
	await rejectsWithCode(store.savePairingWindow({ attempts: 0, windowStartedAt: T }), 'session/bad-pairing-window')
	assert.deepEqual(await store.loadPairingWindow(), { attempts: 3, windowStartedAt: T })
	await store.savePairingWindow({ attempts: 0, windowStartedAt: 0 })
	assert.deepEqual(await store.loadPairingWindow(), { attempts: 0, windowStartedAt: 0 })
})
