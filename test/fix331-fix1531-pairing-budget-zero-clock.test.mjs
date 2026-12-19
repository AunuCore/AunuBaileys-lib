// fix1531 — HB-907 addendum 5: a PairingMachine whose
// clock reads exactly 0 stamped {attempts:1,
// windowStartedAt:0}, a window its own stores refused
// as incoherent — the budget never persisted and every
// restart refunded it. A zero start beside a positive
// count is now an epoch-start window in both stores,
// judged oldest by the monotonic guards.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MemoryCredsStore, PairingMachine } from '../dist/esm/kernel/session/index.js'
import { makeAuthStateFromStore, MemoryAuthKeyValueStore } from '../dist/esm/store/auth-state.js'

const zeroClockSnapshot = () => {
	const machine = new PairingMachine({ now: () => 0 })
	machine.dispatch('begin')
	machine.dispatch('transport-open')
	machine.dispatch('handshake-done')
	machine.dispatch('attempt-failed')
	return machine.snapshotAttemptWindow()
}

test('zero-clock snapshot persists in the memory creds store', async () => {
	const snap = zeroClockSnapshot()
	assert.deepEqual(snap, { attempts: 1, windowStartedAt: 0 })
	const store = new MemoryCredsStore()
	await store.savePairingWindow(snap)
	assert.deepEqual(await store.loadPairingWindow(), { attempts: 1, windowStartedAt: 0 })
})

test('zero-clock snapshot persists in the auth-state adapter', async () => {
	const snap = zeroClockSnapshot()
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	try {
		await auth.credsStore.savePairingWindow(snap)
		assert.deepEqual(await auth.credsStore.loadPairingWindow(), { attempts: 1, windowStartedAt: 0 })
	} finally {
		auth.dispose()
	}
})

test('epoch-start window loses to a later window in the monotonic guard', async () => {
	const store = new MemoryCredsStore()
	await store.savePairingWindow({ attempts: 3, windowStartedAt: 1700000000000 })
	await store.savePairingWindow({ attempts: 1, windowStartedAt: 0 })
	assert.deepEqual(await store.loadPairingWindow(), { attempts: 3, windowStartedAt: 1700000000000 })
})

test('mirror shape (start without attempts) still refuses', async () => {
	const store = new MemoryCredsStore()
	await assert.rejects(
		() => store.savePairingWindow({ attempts: 0, windowStartedAt: 1700000000000 }),
		(err) => err?.code === 'session/bad-pairing-window'
	)
})

test('restored epoch-start window keeps its count for one window', () => {
	const machine = new PairingMachine({ now: () => 1700000000000, maxAttempts: 5 })
	machine.restoreAttemptWindow({ attempts: 2, windowStartedAt: 0 })
	assert.equal(machine.attempts, 2)
})
