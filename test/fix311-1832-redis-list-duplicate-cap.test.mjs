// fix311-1832 — HB-982 addendum 214 (batch 3.1.1 group A):
// the redis list walks counted copies of one key against
// the enumeration cap (SCAN repeats keys while the table
// rehashes; a KEYS answer can carry duplicates), so
// 50.001 copies of one key refused the list whole while
// the trim listing over the same answer counted one.
// Both walks now dedupe during the walk; the cap counts
// unique own keys. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { RedisKeyValueStore } from '../dist/esm/store/auth-state.js'

const OWN = 'auth:default:creds'
const baseClient = {
	get: async () => null,
	set: async () => 'OK',
	del: async () => 1,
	keys: async () => []
}

test('fix1832: KEYS answer with 50.001 copies of one key lists that key', async () => {
	const client = { ...baseClient, keys: async () => Array.from({ length: 50_001 }, () => OWN) }
	const store = new RedisKeyValueStore(client)
	assert.deepEqual(await store.list('default:'), ['default:creds'])
})

test('fix1832: SCAN batches repeating one key 51.000 times list that key', async () => {
	let call = 0
	const client = {
		...baseClient,
		scan: async () => {
			call += 1
			const batch = Array.from({ length: 1000 }, () => OWN)
			return call >= 51 ? ['0', batch] : [String(call), batch]
		}
	}
	const store = new RedisKeyValueStore(client)
	assert.deepEqual(await store.list('default:'), ['default:creds'])
})
