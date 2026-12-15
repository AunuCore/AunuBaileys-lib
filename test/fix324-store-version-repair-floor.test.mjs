// fix324-store-version-repair-floor.test.mjs — Batch 3.0.24
// regression tests (group F, store/auth/migration):
// - HB-1000 add. 6: when a late write landed under the
//   highest committed version and the repair write then
//   FAILED, the failure was swallowed and the chain entry
//   released — the monotonic floor (highestCommitted) was
//   lost with it, and the next instance over the regressed
//   storage remembered the older version. The floor is now
//   pending until a repair lands: the chain entry survives,
//   and remembered() retries the repair opportunistically.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createVersionStore } from '../dist/esm/services/version-store.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('HB-1000 add.6: a failed repair write keeps the floor pending until a retry lands it', async () => {
	const backing = { text: undefined }
	let failWrites = false
	let releaseGate9
	const gate9 = new Promise((resolve) => {
		releaseGate9 = resolve
	})
	const storage = {
		read: async () => backing.text,
		write: (text) => {
			if (failWrites) return Promise.reject(new Error('EACCES: repair rename refused'))
			if (text.includes('[2,3000,9]')) {
				return gate9.then(() => {
					backing.text = text
				})
			}

			backing.text = text
			return Promise.resolve()
		}
	}

	// Store A learns 9; its write is abandoned at the port
	// bound (still gated), and the late-write repair is armed.
	const storeA = createVersionStore({ storage, fetchLatest: async () => [2, 3000, 9], portTimeoutMs: 20 })
	assert.deepEqual(await storeA.resolve(), [2, 3000, 9])
	assert.equal(backing.text, undefined, 'the 9 write is still gated')

	// Store B (same storage, same chain) learns and lands 10.
	const storeB = createVersionStore({ storage, fetchLatest: async () => [2, 3000, 10], portTimeoutMs: 20 })
	assert.deepEqual(await storeB.resolve(), [2, 3000, 10])
	assert.ok(backing.text.includes('[2,3000,10]'))

	// The gated 9 lands late, regressing storage; the repair
	// write now fails.
	failWrites = true
	releaseGate9()
	await sleep(80)
	assert.ok(backing.text.includes('[2,3000,9]'), 'the late write regressed storage and the repair could not land')

	// The floor still answers 10 on the live chain...
	assert.deepEqual(await storeA.remembered(), [2, 3000, 10])
	assert.ok(backing.text.includes('[2,3000,9]'), 'storage is still regressed while writes fail')

	// ...and once writes recover, remembered() retries the
	// pending repair and lands the floor on disk.
	failWrites = false
	assert.deepEqual(await storeA.remembered(), [2, 3000, 10])
	assert.ok(backing.text.includes('[2,3000,10]'), 'the opportunistic repair must land the floor')

	// A fresh instance over a fresh storage object (a new
	// chain, like a process restart) remembers 10 — pre-fix
	// it remembered the regressed 9.
	const freshStorage = {
		read: async () => backing.text,
		write: async (text) => {
			backing.text = text
		}
	}
	const fresh = createVersionStore({ storage: freshStorage, portTimeoutMs: 20 })
	assert.deepEqual(await fresh.remembered(), [2, 3000, 10])
})

test('HB-1000 add.6: control — a repair that lands in bound still restores the floor immediately', async () => {
	const backing = { text: undefined }
	let releaseGate9
	const gate9 = new Promise((resolve) => {
		releaseGate9 = resolve
	})
	const storage = {
		read: async () => backing.text,
		write: (text) => {
			if (text.includes('[2,3000,9]')) {
				return gate9.then(() => {
					backing.text = text
				})
			}

			backing.text = text
			return Promise.resolve()
		}
	}
	const storeA = createVersionStore({ storage, fetchLatest: async () => [2, 3000, 9], portTimeoutMs: 20 })
	await storeA.resolve()
	const storeB = createVersionStore({ storage, fetchLatest: async () => [2, 3000, 10], portTimeoutMs: 20 })
	await storeB.resolve()
	releaseGate9()
	await sleep(80)
	assert.ok(backing.text.includes('[2,3000,10]'), 'the in-bound repair rewrites storage back up to 10')
	assert.deepEqual(await storeA.remembered(), [2, 3000, 10])
})
