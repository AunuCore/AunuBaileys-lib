// fix313-1957-mongo-find-bind-throw.test.mjs — HB-1004
// addendum 390 (batch 3.1.3 item 287): MongoKeyValueStore was
// the one backend binding a host method (.bind(collection))
// unguarded, so a find whose bind slot throws escaped the
// constructor raw. find is now invoked through .call like
// every sibling backend method.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MongoKeyValueStore } from '../dist/esm/store/auth-state.js'

const collectionWith = (find) => ({
	findOne: async () => null,
	updateOne: async () => ({ acknowledged: true, matchedCount: 1, modifiedCount: 1, upsertedCount: 0 }),
	deleteOne: async () => ({ acknowledged: true, deletedCount: 1 }),
	find
})

test('a find whose bind slot throws constructs and lists, bound to the collection', async () => {
	const find = function () {
		// Proves the collection still arrives as `this`.
		assert.equal(this.marker, 'collection-this')
		return { toArray: async () => [{ _id: 'session:a' }], close: async () => undefined }
	}
	Object.defineProperty(find, 'bind', {
		get() {
			throw new Error('bind boom')
		}
	})
	const collection = collectionWith(find)
	collection.marker = 'collection-this'
	const store = new MongoKeyValueStore(collection)
	assert.deepEqual(await store.list('session:'), ['session:a'])
})

test('control: a plain find constructs and lists', async () => {
	const store = new MongoKeyValueStore(
		collectionWith(() => ({ toArray: async () => [{ _id: 'session:b' }], close: async () => undefined }))
	)
	assert.deepEqual(await store.list('session:'), ['session:b'])
})
