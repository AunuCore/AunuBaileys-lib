// fix311-1800 — HB-795 addendum 131 (batch 3.1.1 group A):
// a message secret saved with an already-past expiry
// resolved as stored and enforceCap evicted a LIVE secret
// to make room for the corpse at the cap; the next load
// answered undefined and deleted it. A dead-on-arrival
// secret now takes no slot (the BoundedMap already-
// expired pattern): the save resolves, no live secret is
// evicted, and an existing record under the id is dropped
// like the load would have answered. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

const SECRET = new Uint8Array(32).fill(7)
const ENCODED = Buffer.from(SECRET).toString('base64')

const rawStore = () => {
	const map = new Map()
	return {
		map,
		get: async (key) => map.get(key),
		set: async (key, value) => {
			map.set(key, value)
		},
		delete: async (key) => {
			map.delete(key)
		},
		list: async (prefix) => [...map.keys()].filter((key) => key.startsWith(prefix))
	}
}

test('fix1800: a past-expiry save at the cap evicts no live secret', async () => {
	const backend = rawStore()
	for (let i = 0; i < 10_000; i += 1) {
		backend.map.set(`default:message-secret:chat${i}:msg${i}`, ENCODED)
	}

	const auth = makeAuthStateFromStore(backend)
	await auth.signalStore.saveMessageSecret('chatX', 'msgX', SECRET, 1)
	assert.equal(auth.evictionCounts().messageSecret, 0, 'no live secret was evicted for the dead one')
	assert.equal((await backend.list('default:message-secret:')).length, 10_000)
	assert.deepEqual(await auth.signalStore.loadMessageSecret('chat0', 'msg0'), SECRET, 'the oldest live secret survives')
	assert.equal(await auth.signalStore.loadMessageSecret('chatX', 'msgX'), undefined)
	auth.dispose()
})

test('fix1800: a past-expiry save drops the live record under its own id', async () => {
	const backend = rawStore()
	const auth = makeAuthStateFromStore(backend)
	await auth.signalStore.saveMessageSecret('chatY', 'msgY', SECRET, Date.now() + 3_600_000)
	assert.deepEqual(await auth.signalStore.loadMessageSecret('chatY', 'msgY'), SECRET)
	await auth.signalStore.saveMessageSecret('chatY', 'msgY', SECRET, 1)
	assert.equal(await auth.signalStore.loadMessageSecret('chatY', 'msgY'), undefined)
	assert.equal(backend.map.has('default:message-secret:chatY:msgY'), false, 'no corpse record is retained')
	auth.dispose()
})

test('fix1800 control: a future-expiry save still stores and loads', async () => {
	const backend = rawStore()
	const auth = makeAuthStateFromStore(backend)
	await auth.signalStore.saveMessageSecret('chatZ', 'msgZ', SECRET, Date.now() + 3_600_000)
	assert.deepEqual(await auth.signalStore.loadMessageSecret('chatZ', 'msgZ'), SECRET)
	auth.dispose()
})
