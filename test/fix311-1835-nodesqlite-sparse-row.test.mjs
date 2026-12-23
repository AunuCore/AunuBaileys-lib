// fix311-1835 — HB-1015 addendum 47 (batch 3.1.1 group A):
// makeNodeSqliteClient coerced a non-string/absent row
// field to '', so a sparse row ({k: 'k1'} with no v, or
// v: 42) became a stored empty string and bypassed the
// corrupt-record verdict the direct SQL client path
// gives the same row. Fields now ride through as read
// and SqlKeyValueStore judges them. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SqlKeyValueStore, makeNodeSqliteClient } from '../dist/esm/store/auth-state.js'

const storeWithRows = (rows) => {
	const database = {
		prepare: () => ({
			run: () => ({ changes: 1 }),
			all: () => rows
		}),
		close: () => {}
	}
	return new SqlKeyValueStore(makeNodeSqliteClient(database), 'sqlite')
}

test('fix1835: a sparse node:sqlite row without v refuses corrupt-record', async () => {
	const store = storeWithRows([{ k: 'k1' }])
	await assert.rejects(store.get('k1'), (err) => err.code === 'auth-state/corrupt-record')
})

test('fix1835: a numeric v refuses corrupt-record', async () => {
	const store = storeWithRows([{ k: 'k1', v: 42 }])
	await assert.rejects(store.get('k1'), (err) => err.code === 'auth-state/corrupt-record')
})

test('fix1835 control: a well-formed row loads its value', async () => {
	const store = storeWithRows([{ k: 'k1', v: 'v1' }])
	assert.equal(await store.get('k1'), 'v1')
})
