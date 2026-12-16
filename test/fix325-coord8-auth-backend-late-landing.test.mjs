// fix325-coord8-auth-backend-late-landing.test.mjs —
// batch 3.0.25 COORD8 item 347 (HB-1043 addendum 24,
// MEDIUM): a backend write slower than
// backendTimeoutMs was rejected to its caller while
// still in flight; the serialization chain advanced
// and the late landing resurrected records after
// clearAll, overwrote newer saves, and deleted them.
// The chain tail now waits the write's real
// settlement (the caller still gets the timeout
// verdict at the bound), and clearAll drains its own
// sweep writes. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const PIN_A = new Uint8Array(33).fill(0x0a)
const PIN_B = new Uint8Array(33).fill(0x0b)
PIN_A[0] = 5
PIN_B[0] = 5
const PEER = '628222'

const hasCode = (code) => (err) => err && err.code === code

// A backend whose set/delete can be armed to land late:
// the call returns a promise that applies the write
// only after the delay, like a slow disk or network
// store.
const slowBackend = () => {
	const inner = new MemoryAuthKeyValueStore()
	const gate = { delaySetMs: 0, delayDeleteMs: 0 }
	return {
		inner,
		gate,
		get: (key) => inner.get(key),
		list: (prefix) => inner.list(prefix),
		set: async (key, value) => {
			if (gate.delaySetMs > 0) {
				await sleep(gate.delaySetMs)
			}

			return inner.set(key, value)
		},
		delete: async (key) => {
			if (gate.delayDeleteMs > 0) {
				await sleep(gate.delayDeleteMs)
			}

			return inner.delete(key)
		}
	}
}

test('item 347: a save that lost its timeout race lands before the next save, not over it', async () => {
	const backend = slowBackend()
	const auth = makeAuthStateFromStore(backend, { backendTimeoutMs: 50 })
	backend.gate.delaySetMs = 250
	await assert.rejects(() => auth.signalStore.savePeerIdentity(PEER, PIN_A), hasCode('auth-state/backend-failed'))
	backend.gate.delaySetMs = 0
	await auth.signalStore.savePeerIdentity(PEER, PIN_B)
	await sleep(400)
	const loaded = await auth.signalStore.loadPeerIdentity(PEER)
	assert.deepEqual([...loaded], [...PIN_B], 'the newer save stands; the stale landing went first')
	auth.dispose()
})

test('item 347: clearAll waits out an in-flight write instead of being resurrected by it', async () => {
	const backend = slowBackend()
	const auth = makeAuthStateFromStore(backend, { backendTimeoutMs: 50 })
	backend.gate.delaySetMs = 250
	await assert.rejects(() => auth.signalStore.savePeerIdentity(PEER, PIN_A), hasCode('auth-state/backend-failed'))
	backend.gate.delaySetMs = 0
	await auth.clearAll()
	await sleep(400)
	assert.equal(await auth.signalStore.loadPeerIdentity(PEER), undefined, 'no record resurrected after the clear')
	auth.dispose()
})

test('item 347: a delete that lost its timeout race lands before the next save, not over it', async () => {
	const backend = slowBackend()
	const auth = makeAuthStateFromStore(backend, { backendTimeoutMs: 50 })
	await auth.signalStore.savePeerIdentity(PEER, PIN_A)
	backend.gate.delayDeleteMs = 250
	await assert.rejects(() => auth.signalStore.removePeerIdentity(PEER), hasCode('auth-state/backend-failed'))
	backend.gate.delayDeleteMs = 0
	await auth.signalStore.savePeerIdentity(PEER, PIN_B)
	await sleep(400)
	const loaded = await auth.signalStore.loadPeerIdentity(PEER)
	assert.deepEqual([...loaded], [...PIN_B], 'the late delete landed before the newer save')
	auth.dispose()
})

test('item 347 control: a fast backend saves and clears exactly as before', async () => {
	const backend = slowBackend()
	const auth = makeAuthStateFromStore(backend, { backendTimeoutMs: 50 })
	await auth.signalStore.savePeerIdentity(PEER, PIN_A)
	assert.deepEqual([...(await auth.signalStore.loadPeerIdentity(PEER))], [...PIN_A])
	await auth.clearAll()
	assert.equal(await auth.signalStore.loadPeerIdentity(PEER), undefined)
	auth.dispose()
})
