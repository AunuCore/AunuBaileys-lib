// fix2241 (HB-1015 addendum 126): a lawful collection
// object carrying a definitive refusal field beside its
// findOne/updateOne/deleteOne/find methods still served
// creds/signal document gets, though the backend declared
// itself failed. The collection object is now judged in the
// constructor snapshot with the same
// config/invalid-mongo-collection verdict an error-only
// collection already took. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MongoKeyValueStore } from '../dist/esm/store/auth-state.js'

const lawfulCollection = (extra = {}) => ({
	findOne: async () => ({ _id: 'k1', value: 'v3' }),
	updateOne: async () => ({ acknowledged: true, matchedCount: 1 }),
	deleteOne: async () => ({ acknowledged: true, deletedCount: 1 }),
	find: () => ({ toArray: async () => [] }),
	...extra
})

const throwsInvalidCollection = (collection) =>
	assert.throws(() => new MongoKeyValueStore(collection), (err) => err && err.code === 'config/invalid-mongo-collection')

test('fix2241 control: a lawful collection object still serves get', async () => {
	assert.equal(await new MongoKeyValueStore(lawfulCollection()).get('k1'), 'v3')
	assert.equal(await new MongoKeyValueStore(lawfulCollection({ acknowledged: true, error: '' })).get('k1'), 'v3')
})

test('fix2241: a definitive field beside lawful collection methods refuses invalid-mongo-collection', () => {
	throwsInvalidCollection(lawfulCollection({ acknowledged: false }))
	throwsInvalidCollection(lawfulCollection({ error: 'collection refused' }))
})

test('fix2241 contrast: an error-only collection already refused invalid-mongo-collection', () => {
	throwsInvalidCollection({ error: 'collection refused' })
	throwsInvalidCollection({})
})

test('fix2241: a throwing error getter on the collection refuses instead of escaping raw', () => {
	const collection = lawfulCollection()
	Object.defineProperty(collection, 'error', {
		get() {
			throw new Error('getter boom')
		}
	})
	throwsInvalidCollection(collection)
})
