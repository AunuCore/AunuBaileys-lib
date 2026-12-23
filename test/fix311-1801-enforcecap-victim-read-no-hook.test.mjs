// fix311-1801 — HB-982 addendum 211 (batch 3.1.1 group A):
// enforceCap read every trim victim's stored value for
// the eviction fingerprint even when no batch would be
// notified (no onEvict hook, mid-delivery, or sticky
// suppression) — up to 1.000 discarded backend gets per
// trim, network round-trips on the bundled backends.
// The reads now happen only when a batch will actually
// be delivered; counts and deletes are unchanged.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

const SECRET = new Uint8Array(32).fill(7)

const seededStore = () => {
	const map = new Map()
	for (let i = 0; i < 11_000; i += 1) {
		map.set(`default:message-secret:chat${i}:msg${i}`, 'v'.repeat(100))
	}

	let victimGets = 0
	return {
		get victimGets() {
			return victimGets
		},
		get: async (key) => {
			if (key.startsWith('default:message-secret:')) victimGets += 1
			return map.get(key)
		},
		set: async (key, value) => {
			map.set(key, value)
		},
		delete: async (key) => {
			map.delete(key)
		},
		list: async (prefix) => [...map.keys()].filter((key) => key.startsWith(prefix))
	}
}

test('fix1801: a trim without an onEvict hook reads no victim values', async () => {
	const backend = seededStore()
	const auth = makeAuthStateFromStore(backend)
	await auth.signalStore.saveMessageSecret('chatNew', 'msgNew', SECRET)
	assert.equal(auth.evictionCounts().messageSecret, 1000, 'the trim still evicts and counts')
	assert.equal(backend.victimGets, 0, 'no victim value was read for a batch nobody receives')
	auth.dispose()
})

test('fix1801 control: with a hook the victim values are read for the fingerprint', async () => {
	const backend = seededStore()
	const seen = []
	const auth = makeAuthStateFromStore(backend, { onEvict: (eviction) => seen.push(eviction) })
	await auth.signalStore.saveMessageSecret('chatNew', 'msgNew', SECRET)
	assert.equal(auth.evictionCounts().messageSecret, 1000)
	assert.equal(seen.length, 1000)
	assert.equal(backend.victimGets, 1000, 'the delivered batch still fingerprints its victims')
	auth.dispose()
})
