// fix324-store-mongo-list-numeric-id.test.mjs — Batch 3.0.24
// regression tests (group F, store/auth/migration):
// - HB-982 add. 120: MongoKeyValueStore.list judged a
//   document's _id type before the prefix filter — a foreign
//   document with a numeric _id in a shared collection made
//   every list() (and with it every collection save) refuse
//   as corrupt-record for as long as the document sat there.
//   A non-string _id cannot be one of this store's records;
//   it is stepped over like a foreign string id.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MongoKeyValueStore } from '../dist/esm/store/index.js'

const storeWithDocs = (docs) =>
	new MongoKeyValueStore({
		findOne: async () => null,
		updateOne: async () => ({ acknowledged: true, matchedCount: 1, upsertedCount: 0 }),
		deleteOne: async () => ({ acknowledged: true, deletedCount: 1 }),
		find: () => ({ toArray: async () => docs })
	})

test('HB-982 add.120: a numeric-_id foreign document is stepped over, not corruption', async () => {
	const store = storeWithDocs([{ _id: 123 }, { _id: 'a1' }, { _id: 'b1' }, { _id: null }, { _id: 'a2' }])
	assert.deepEqual(await store.list('a'), ['a1', 'a2'])
})

test('HB-982 add.120: an empty-prefix list also steps over non-string ids', async () => {
	const store = storeWithDocs([{ _id: 42 }, { _id: 'x' }])
	assert.deepEqual(await store.list(''), ['x'])
})

test('HB-982 add.120: control — a list of only string ids is unchanged', async () => {
	const store = storeWithDocs([{ _id: 'a1' }, { _id: 'a2' }])
	assert.deepEqual(await store.list('a'), ['a1', 'a2'])
})
