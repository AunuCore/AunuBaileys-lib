// fix311-1765 — HB-1043 addendum 57 (batch 3.1.1 group A):
// a save parked in the backend outlived its instance's
// dispose — the registry entry (epoch/tails/write tracker)
// was deleted, a fresh instance over the same backend and
// namespace built new chains, its clearAll resolved, and
// the parked write then landed and resurrected the cleared
// record. The entry now stays as a tombstone until idle,
// the new instance inherits it, and clearAll drains the
// inherited tracker before its sweep. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('fix1765: clearAll on a recreated instance waits out the disposed predecessor parked write', async () => {
	const map = new Map()
	let release
	const gate = new Promise((resolve) => {
		release = resolve
	})
	let parked = false
	const store = {
		get: async (key) => map.get(key),
		set: async (key, value) => {
			if (key.endsWith('registration-id') && !parked) {
				parked = true
				await gate
			}

			map.set(key, value)
		},
		delete: async (key) => {
			map.delete(key)
		},
		list: async (prefix) => [...map.keys()].filter((key) => key.startsWith(prefix))
	}

	const first = makeAuthStateFromStore(store, { backendTimeoutMs: 50 })
	await assert.rejects(
		first.signalStore.saveRegistrationId(4242),
		(err) => err.code === 'auth-state/backend-failed',
		'the caller settles at the backend bound while the write stays parked'
	)
	first.dispose()

	const second = makeAuthStateFromStore(store, { backendTimeoutMs: 50 })
	let cleared = false
	const clearing = second.clearAll().then(() => {
		cleared = true
	})
	await sleep(150)
	assert.equal(cleared, false, 'clearAll must not resolve ahead of the parked predecessor write')

	release()
	await clearing
	assert.equal(cleared, true)
	assert.equal(await second.signalStore.loadRegistrationId(), undefined, 'the late landing was swept, not resurrected')
	second.dispose()
})

test('fix1765 control: dispose with no parked write still releases and recreates cleanly', async () => {
	const map = new Map()
	const store = {
		get: async (key) => map.get(key),
		set: async (key, value) => {
			map.set(key, value)
		},
		delete: async (key) => {
			map.delete(key)
		},
		list: async (prefix) => [...map.keys()].filter((key) => key.startsWith(prefix))
	}
	const first = makeAuthStateFromStore(store)
	await first.signalStore.saveRegistrationId(1234)
	first.dispose()
	const second = makeAuthStateFromStore(store)
	assert.equal(await second.signalStore.loadRegistrationId(), 1234)
	await second.clearAll()
	assert.equal(await second.signalStore.loadRegistrationId(), undefined)
	second.dispose()
})
