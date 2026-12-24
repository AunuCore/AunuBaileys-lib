// fix2088 (HB-982 addendum 245): with an eviction hook
// installed, one trim read, retained and hashed every victim's
// value for its fingerprint — up to 1.000 victims at the 8 MiB
// per-value cap, with no aggregate bound. The victim reads of
// one trim now share a 32 MiB aggregate budget; past it the
// remaining fingerprints are skipped while the deletes and the
// eviction notice proceed. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

test('fix2088: one trim over 1.000 large victims reads only the aggregate budget', async () => {
	const entries = new Map()
	// One shared 1 MB string stands in for 2.000 large stored
	// values; bytes are counted per backend get, as the trim
	// would pay them over a real backend.
	const largeValue = 'x'.repeat(1_000_000)
	for (let i = 0; i < 2000; i += 1) {
		entries.set(`default:retired-sender-key-ids:g${i}`, largeValue)
	}

	let victimGets = 0
	let victimChars = 0
	let counting = false
	const backend = {
		get: async (key) => {
			const value = entries.get(key)
			if (counting && key.startsWith('default:retired-sender-key-ids:g') && key !== 'default:retired-sender-key-ids:g2000') {
				victimGets += 1
				victimChars += typeof value === 'string' ? value.length : 0
			}

			return value
		},
		set: async (key, value) => {
			entries.set(key, value)
		},
		delete: async (key) => {
			entries.delete(key)
		},
		list: async (prefix) => [...entries.keys()].filter((key) => key.startsWith(prefix))
	}
	const evictions = []
	const auth = makeAuthStateFromStore(backend, { onEvict: (e) => evictions.push(e) })
	try {
		counting = true
		await auth.signalStore.saveRetiredSenderKeyIds('g2000', [2000])
		counting = false
		assert.equal(evictions.length, 1000, 'every victim is still evicted and reported')
		assert.ok(victimGets <= 40, `victim reads stop at the aggregate budget (got ${victimGets})`)
		assert.ok(victimChars <= 40_000_000, `victim bytes read stay bounded (got ${victimChars})`)
		assert.deepEqual(await auth.signalStore.loadRetiredSenderKeyIds('g2000'), [2000])
	} finally {
		auth.dispose()
	}
})

test('fix2088 control: small victims are all read and evicted as before', async () => {
	const entries = new Map()
	for (let i = 0; i < 1001; i += 1) {
		entries.set(`default:retired-sender-key-ids:g${i}`, `[${i}]`)
	}

	const backend = {
		get: async (key) => entries.get(key),
		set: async (key, value) => {
			entries.set(key, value)
		},
		delete: async (key) => {
			entries.delete(key)
		},
		list: async (prefix) => [...entries.keys()].filter((key) => key.startsWith(prefix))
	}
	const evictions = []
	const auth = makeAuthStateFromStore(backend, { onEvict: (e) => evictions.push(e) })
	try {
		await auth.signalStore.saveRetiredSenderKeyIds('g1001', [1001])
		assert.equal(evictions.length, 2)
		assert.deepEqual(await auth.signalStore.loadRetiredSenderKeyIds('g1001'), [1001])
	} finally {
		auth.dispose()
	}
})
