// fix311-1767 — HB-982 addendum 206 (batch 3.1.1 group A):
// the redis list counted FOREIGN keys against the
// enumeration cap before narrowing to its own prefix, so
// 50.001 foreign keys (a pattern-ignoring client, a shared
// keyspace) refused the list while one own key sat in it.
// Both walks (KEYS and SCAN) now narrow during the walk;
// the cap counts unique own keys, foreign entries step
// over under the walk bound. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { RedisKeyValueStore } from '../dist/esm/store/auth-state.js'

const OWN = 'auth:default:session:628333'
const foreign = (count) => Array.from({ length: count }, (_, i) => `foreign:${i}`)

const baseClient = {
	get: async () => null,
	set: async () => 'OK',
	del: async () => 1,
	keys: async () => []
}

test('fix1767: KEYS answer with 50.001 foreign keys and one own key lists the own key', async () => {
	const client = { ...baseClient, keys: async () => [...foreign(50_001), OWN] }
	const store = new RedisKeyValueStore(client)
	assert.deepEqual(await store.list('default:'), ['default:session:628333'])
})

test('fix1767: SCAN batches of foreign keys do not refuse the list', async () => {
	let call = 0
	const client = {
		...baseClient,
		scan: async () => {
			call += 1
			if (call === 1) return ['1', foreign(30_000)]
			return ['0', [...foreign(20_001).map((key) => `other:${key}`), OWN]]
		}
	}
	const store = new RedisKeyValueStore(client)
	assert.deepEqual(await store.list('default:'), ['default:session:628333'])
})

test('fix1767 control: 50.001 unique own keys still refuse', async () => {
	const own = Array.from({ length: 50_001 }, (_, i) => `auth:default:key-${i}`)
	const client = { ...baseClient, keys: async () => own }
	const store = new RedisKeyValueStore(client)
	await assert.rejects(store.list('default:'), (err) => err.code === 'auth-state/corrupt-record')
})
