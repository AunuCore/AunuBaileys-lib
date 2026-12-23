// fix1873 (HB-1015 addendum 59): the adapter discarded the
// host store's drain ack — a drain answering false/null
// ("not drained") let the chain and clearAll advance as if
// the inner landing had been waited out, and the late write
// resurrected the cleared record. The drain ack is now
// judged and the failure delivered to clearAll; a void ack
// stays lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// The store's set lands late (the shape the drain slot
// exists to cover); drainBackendWrites is the only thing
// that can wait it out.
const lateStore = (drain) => {
	const map = new Map()
	const inner = { landed: Promise.resolve() }
	return {
		map,
		get: async (key) => map.get(key),
		set: async (key, value) => {
			inner.landed = sleep(30).then(() => {
				map.set(key, value)
			})
		},
		delete: async (key) => {
			map.delete(key)
		},
		list: async (prefix) => [...map.keys()].filter((key) => key.startsWith(prefix)),
		drainBackendWrites: () => drain(inner)
	}
}

for (const ack of [false, null]) {
	test(`fix1873: a drain ack of ${String(ack)} fails clearAll instead of resurrecting`, async () => {
		let refusing = true
		const store = lateStore(async (inner) => {
			if (refusing) return ack
			await inner.landed
			return undefined
		})
		const auth = makeAuthStateFromStore(store)
		await auth.signalStore.saveRegistrationId(4242)
		await assert.rejects(auth.clearAll(), (err) => err.code === 'auth-state/drain-failed')
		// Once the host drain really waits, the retry sweeps
		// whatever landed meanwhile.
		refusing = false
		await sleep(60)
		await auth.clearAll()
		assert.equal(await auth.signalStore.loadRegistrationId(), undefined)
		auth.dispose()
	})
}

test('fix1873 control: a drain that really waits lets clearAll sweep the landing', async () => {
	const store = lateStore(async (inner) => {
		await inner.landed
	})
	const auth = makeAuthStateFromStore(store)
	await auth.signalStore.saveRegistrationId(4242)
	await auth.clearAll()
	assert.equal(await auth.signalStore.loadRegistrationId(), undefined)
	auth.dispose()
})
