// fix311-1799 — HB-982 addendum 210 (batch 3.1.1 group A):
// the SQL and Mongo list() walks counted duplicate rows/
// documents against the enumeration cap and deduped only
// afterwards, so 50.001 copies of one key (a join without
// DISTINCT, a legacy adapter) refused the list whole
// while the trim listing over the same answer counted
// one key. Both walks now dedupe during the walk; the
// cap counts unique keys, the walk bound still counts
// every row/document stepped over. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MongoKeyValueStore, SqlKeyValueStore } from '../dist/esm/store/auth-state.js'

test('fix1799: SQL list with 50.001 copies of one key lists that key', async () => {
	const rows = Array.from({ length: 50_001 }, () => ({ k: 'default:creds' }))
	const client = {
		execute: async () => {},
		query: async (sql) => (sql.includes('v AS v') ? [] : rows)
	}
	const store = new SqlKeyValueStore(client, 'sqlite')
	assert.deepEqual(await store.list('default:'), ['default:creds'])
})

test('fix1799: Mongo list with 50.001 copies of one document lists that key', async () => {
	const docs = Array.from({ length: 50_001 }, () => ({ _id: 'default:creds' }))
	const collection = {
		findOne: async () => null,
		updateOne: async () => ({ acknowledged: true, matchedCount: 0, upsertedCount: 1 }),
		deleteOne: async () => ({ acknowledged: true, deletedCount: 0 }),
		find: () => ({ toArray: async () => docs })
	}
	const store = new MongoKeyValueStore(collection)
	assert.deepEqual(await store.list('default:'), ['default:creds'])
})

test('fix1799 control: 50.001 unique SQL keys still refuse', async () => {
	const rows = Array.from({ length: 50_001 }, (_, i) => ({ k: `default:key-${i}` }))
	const client = {
		execute: async () => {},
		query: async (sql) => (sql.includes('v AS v') ? [] : rows)
	}
	const store = new SqlKeyValueStore(client, 'sqlite')
	await assert.rejects(store.list('default:'), (err) => err.code === 'auth-state/corrupt-record')
})
