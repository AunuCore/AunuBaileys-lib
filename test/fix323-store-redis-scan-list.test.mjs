// fix323-store-redis-scan-list.test.mjs — Batch 3.0.23
// regression tests (group F1, store/auth):
// - HB-982 add. 110: RedisKeyValueStore.list ran KEYS on
//   every call — and list runs after every collection save
//   (enforceCap) — so a full-keyspace blocking scan rode
//   the hottest path. The client interface now takes an
//   optional scan; list walks its cursor with the same
//   MATCH pattern and enumeration cap, and clients without
//   scan keep the KEYS path unchanged.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { RedisKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/index.js'

const rejectsWithCode = async (promise, code) => {
	await assert.rejects(promise, (err) => {
		assert.ok(!(err instanceof TypeError), `expected a structured error, got raw TypeError: ${err.message}`)
		assert.equal(err.code, code)
		return true
	})
}

const unescapeGlob = (pattern) => pattern.replace(/\\(.)/g, '$1')

const makeClient = ({ withScan = true, scanImpl } = {}) => {
	const data = new Map()
	const calls = { keys: 0, scan: 0 }
	const matching = (pattern) => {
		const literal = unescapeGlob(pattern.endsWith('*') ? pattern.slice(0, -1) : pattern)
		return [...data.keys()].filter((key) => key.startsWith(literal)).sort()
	}
	const client = {
		get: async (key) => data.get(key) ?? null,
		set: async (key, value) => {
			data.set(key, value)
			return 'OK'
		},
		del: async (key) => (data.delete(key) ? 1 : 0),
		keys: async (pattern) => {
			calls.keys += 1
			return matching(pattern)
		}
	}
	if (withScan) {
		client.scan =
			scanImpl ??
			(async (cursor, pattern) => {
				calls.scan += 1
				const all = matching(pattern)
				const start = Number(cursor)
				const batch = all.slice(start, start + 2)
				// A rehashing table may repeat a key across
				// batches and answer an empty batch mid-walk.
				if (start === 2) batch.push(all[0])
				const next = start + 2 >= all.length ? '0' : String(start + 2)
				return [next, batch]
			})
	}

	return { client, data, calls }
}

test('HB-982 add.110: list walks SCAN and never calls KEYS when scan is supplied', async () => {
	const { client, calls } = makeClient()
	const store = new RedisKeyValueStore(client)
	for (const key of ['ns:a', 'ns:b', 'ns:c', 'ns:d', 'ns:e', 'other:x']) {
		await store.set(key, 'v')
	}

	const listed = await store.list('ns:')
	assert.deepEqual([...listed].sort(), ['ns:a', 'ns:b', 'ns:c', 'ns:d', 'ns:e'])
	assert.equal(calls.keys, 0, 'KEYS was not called')
	assert.ok(calls.scan >= 3, 'the cursor walk ran in batches')
})

test('HB-982 add.110: the {cursor, keys} answer form is accepted', async () => {
	const { client } = makeClient({
		scanImpl: async (cursor, pattern) => {
			const literal = unescapeGlob(pattern.slice(0, -1))
			return { cursor: 0, keys: [`${literal}only`] }
		}
	})
	const store = new RedisKeyValueStore(client)
	assert.deepEqual(await store.list('ns:'), ['ns:only'])
})

test('HB-982 add.110: a cursor that never ends refuses instead of walking forever', async () => {
	const { client } = makeClient({
		scanImpl: async () => ['7', []]
	})
	const store = new RedisKeyValueStore(client)
	await rejectsWithCode(store.list('ns:'), 'auth-state/corrupt-record')
})

test('HB-982 add.110: a malformed scan answer refuses structured', async () => {
	const badBatch = makeClient({ scanImpl: async () => ['0', [42]] })
	await rejectsWithCode(new RedisKeyValueStore(badBatch.client).list('ns:'), 'auth-state/corrupt-record')

	const badShape = makeClient({ scanImpl: async () => 'nope' })
	await rejectsWithCode(new RedisKeyValueStore(badShape.client).list('ns:'), 'auth-state/corrupt-record')
})

test('HB-982 add.110: a present non-function scan is a config refusal, not a fallback', () => {
	const { client } = makeClient({ withScan: false })
	client.scan = 'scan'
	assert.throws(
		() => new RedisKeyValueStore(client),
		(err) => err.code === 'config/invalid-redis-client'
	)
})

test('HB-982 add.110: clients without scan keep the KEYS path', async () => {
	const { client, calls } = makeClient({ withScan: false })
	const store = new RedisKeyValueStore(client)
	await store.set('ns:a', 'v')
	await store.set('ns:b', 'v')
	assert.deepEqual([...(await store.list('ns:'))].sort(), ['ns:a', 'ns:b'])
	assert.ok(calls.keys >= 1, 'KEYS served the list')
})

test('HB-982 add.110: adapter saves trim through SCAN, not KEYS', async () => {
	const { client, calls } = makeClient()
	const auth = makeAuthStateFromStore(new RedisKeyValueStore(client))
	const pair = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	await auth.signalStore.savePeerIdentity('628111', pair.publicKey)
	assert.ok(calls.scan >= 1, 'the post-save trim listed through SCAN')
	assert.equal(calls.keys, 0, 'no adapter list fell back to KEYS')
	assert.ok(await auth.signalStore.loadPeerIdentity('628111'), 'the pin roundtrips over the scan-backed store')
})
