// fix311-1741 — HB-1046 addendum 9: enforceCap froze its victim
// list at sort time, then awaited per-victim backend reads and
// deletes. A load hit landing in that window stamped the victim
// fresh, yet the frozen list still evicted it. The victim is now
// re-judged at delete time against the selection sequence.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

test('fix1741: a victim loaded during the trim window survives the trim', async () => {
	const map = new Map()
	let gateArmed = false
	let releaseGate
	let gateHit
	const gateHitPromise = new Promise((resolve) => {
		gateHit = resolve
	})
	const backend = {
		async get(key) {
			if (gateArmed && key.endsWith('retired-sender-key-ids:g0')) {
				gateArmed = false
				gateHit()
				await new Promise((resolve) => {
					releaseGate = resolve
				})
			}

			return map.get(key)
		},
		async set(key, value) {
			map.set(key, value)
		},
		async delete(key) {
			map.delete(key)
		},
		async list(prefix) {
			return [...map.keys()].filter((key) => key.startsWith(prefix))
		}
	}
	const evictions = []
	const auth = makeAuthStateFromStore(backend, { onEvict: (e) => evictions.push(e) })
	try {
		for (let i = 0; i < 1000; i += 1) {
			await auth.signalStore.saveRetiredSenderKeyIds(`g${i}`, [i])
		}

		// The next save trims one victim (g0, the coldest). Its
		// value read is gated; while it waits, a load hit stamps
		// g0 fresh.
		gateArmed = true
		const saving = auth.signalStore.saveRetiredSenderKeyIds('g1000', [1000])
		await gateHitPromise
		const hot = await auth.signalStore.loadRetiredSenderKeyIds('g0')
		assert.deepEqual(hot, [0], 'the load hit lands during the trim window')
		releaseGate()
		await saving
		const after = await auth.signalStore.loadRetiredSenderKeyIds('g0')
		assert.deepEqual(after, [0], 'the freshly loaded victim is not evicted by the frozen list')
		assert.equal(evictions.length, 0, 'no eviction is reported for the spared victim')
		const newest = await auth.signalStore.loadRetiredSenderKeyIds('g1000')
		assert.deepEqual(newest, [1000])
	} finally {
		auth.dispose()
	}
})

test('fix1741 control: an untouched cold victim still evicts', async () => {
	const map = new Map()
	const backend = {
		async get(key) {
			return map.get(key)
		},
		async set(key, value) {
			map.set(key, value)
		},
		async delete(key) {
			map.delete(key)
		},
		async list(prefix) {
			return [...map.keys()].filter((key) => key.startsWith(prefix))
		}
	}
	const auth = makeAuthStateFromStore(backend, {})
	try {
		for (let i = 0; i < 1000; i += 1) {
			await auth.signalStore.saveRetiredSenderKeyIds(`g${i}`, [i])
		}

		await auth.signalStore.saveRetiredSenderKeyIds('g1000', [1000])
		assert.equal(await auth.signalStore.loadRetiredSenderKeyIds('g0'), undefined, 'the cold victim evicts as before')
	} finally {
		auth.dispose()
	}
})
