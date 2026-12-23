// fix311-1783b — adapter mirror of fix1783 (HB-1046
// addendum 10): the auth-state adapter's loadMessageSecret
// did not refresh write-order recency on a hit, so a hot
// secret read for repeated edits/revokes aged at its save
// (or the flooded-backend baseline) and was the first cap
// victim ahead of colder secrets — the in-memory store
// already refreshed, the production backend did not.
// Fully offline, against a raw in-memory backend prefilled
// to the 10.000-secret cap.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

const SECRET = new Uint8Array(32).fill(7)
const ENCODED = Buffer.from(SECRET).toString('base64')
const msgId = (i) => `m${String(i).padStart(5, '0')}`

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

const prefillToCap = (backend, hotValue = ENCODED) => {
	for (let i = 0; i < 10_000; i += 1) {
		backend.map.set(`default:message-secret:chat:${msgId(i)}`, i === 0 ? hotValue : ENCODED)
	}
}

test('fix1783b: a loaded secret survives the next cap eviction on the adapter', async () => {
	const backend = rawStore()
	prefillToCap(backend)
	const auth = makeAuthStateFromStore(backend)
	assert.deepEqual(await auth.signalStore.loadMessageSecret('chat', msgId(0)), SECRET)
	await auth.signalStore.saveMessageSecret('chat', 'm10000', SECRET)
	assert.equal((await backend.list('default:message-secret:')).length, 10_000, 'the cap still holds')
	assert.deepEqual(await auth.signalStore.loadMessageSecret('chat', msgId(0)), SECRET, 'hot secret survives')
	assert.equal(await auth.signalStore.loadMessageSecret('chat', msgId(1)), undefined, 'coldest secret is the victim')
	auth.dispose()
})

test('fix1783b: an expiry-carrying loaded secret also refreshes recency', async () => {
	const backend = rawStore()
	prefillToCap(backend, `${Date.now() + 3_600_000}.${ENCODED}`)
	const auth = makeAuthStateFromStore(backend)
	assert.deepEqual(await auth.signalStore.loadMessageSecret('chat', msgId(0)), SECRET)
	await auth.signalStore.saveMessageSecret('chat', 'm10000', SECRET)
	assert.deepEqual(await auth.signalStore.loadMessageSecret('chat', msgId(0)), SECRET, 'hot secret survives')
	assert.equal(await auth.signalStore.loadMessageSecret('chat', msgId(1)), undefined, 'coldest secret is the victim')
	auth.dispose()
})

test('fix1783b control: an expired secret is still dropped, not handed back', async () => {
	const backend = rawStore()
	backend.map.set('default:message-secret:chat:m00000', `1.${ENCODED}`)
	const auth = makeAuthStateFromStore(backend)
	assert.equal(await auth.signalStore.loadMessageSecret('chat', 'm00000'), undefined)
	assert.equal(backend.map.has('default:message-secret:chat:m00000'), false, 'the expired record is deleted')
	auth.dispose()
})
