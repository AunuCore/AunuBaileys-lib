// fix332-fix1651-message-secret-expiry-race —
// HB-795 addendum 119 (batch 3.0.32 item 83): the
// adapter loadMessageSecret judged expiry from a
// read taken outside the 'message-secret:' chain,
// then queued an unconditional delete inside it — a
// fresh save landing between the stale read and the
// delete task was deleted by the old record's
// verdict: the save resolved stored, the next load
// answered undefined, and the edit/revoke evidence
// was silently lost. The delete task now re-reads
// the current record inside the chain and drops it
// only while it is still expired; a fresh record is
// kept and its bytes are the answer.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

const secretOld = new Uint8Array(32).fill(0x11)
const secretNew = new Uint8Array(32).fill(0x22)
const KEY = 'default:message-secret:chat1:msg1'

const makeBackend = () => {
	const map = new Map()
	let gate = null
	return {
		map,
		armGate(key) {
			let release
			const promise = new Promise((resolve) => {
				release = resolve
			})
			gate = { key, promise, release }
		},
		releaseGate() {
			gate?.release()
			gate = null
		},
		async get(key) {
			const value = map.get(key)
			if (gate && key === gate.key) {
				const captured = value
				return gate.promise.then(() => captured)
			}
			return value
		},
		async set(key, value) {
			map.set(key, value)
		},
		async delete(key) {
			map.delete(key)
		},
		async list(prefix) {
			return [...map.keys()].filter((k) => k.startsWith(prefix))
		}
	}
}

test('control: an expired record alone loads undefined, drops, and a later fresh save loads back', async () => {
	const backend = makeBackend()
	const auth = makeAuthStateFromStore(backend)
	try {
		await auth.signalStore.saveMessageSecret('chat1', 'msg1', secretOld, 1)
		assert.equal(await auth.signalStore.loadMessageSecret('chat1', 'msg1'), undefined)
		assert.equal(backend.map.has(KEY), false)
		await auth.signalStore.saveMessageSecret('chat1', 'msg1', secretNew, Date.now() + 60_000)
		const fresh = await auth.signalStore.loadMessageSecret('chat1', 'msg1')
		assert.deepEqual([...fresh], [...secretNew])
	} finally {
		auth.dispose()
	}
})

test('a fresh save landing under a gated expired read survives the expiry delete', async () => {
	const backend = makeBackend()
	const auth = makeAuthStateFromStore(backend)
	try {
		// fix1800: a past-expiry save no longer stores a corpse,
		// so the expired record this race judges is seeded
		// straight into the backend (a pre-fix/foreign record).
		backend.map.set(KEY, `1.${Buffer.from(secretOld).toString('base64')}`)
		backend.armGate(KEY)
		const loadPromise = auth.signalStore.loadMessageSecret('chat1', 'msg1')
		await auth.signalStore.saveMessageSecret('chat1', 'msg1', secretNew, Date.now() + 60_000)
		backend.releaseGate()
		const firstLoad = await loadPromise
		assert.deepEqual([...firstLoad], [...secretNew])
		const secondLoad = await auth.signalStore.loadMessageSecret('chat1', 'msg1')
		assert.deepEqual([...secondLoad], [...secretNew])
		assert.equal(backend.map.has(KEY), true)
	} finally {
		auth.dispose()
	}
})
