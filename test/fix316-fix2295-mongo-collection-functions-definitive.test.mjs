// fix2295 (HB-1015 addendum 132): a lawful mongo
// collection whose findOne/updateOne/deleteOne/find
// functions carried a definitive refusal field was accepted
// and served reads/lists, though the function declared
// itself failed; the collection object was already judged
// (fix2241), its functions were not. Each function is now
// judged in the constructor snapshot with the same
// config/invalid-mongo-collection verdict a non-function
// already took. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MongoKeyValueStore } from '../dist/esm/store/auth-state.js'

const lawfulCollection = () => ({
	findOne: async () => ({ _id: 'k1', value: 'v3' }),
	updateOne: async () => ({ acknowledged: true, matchedCount: 1 }),
	deleteOne: async () => ({ acknowledged: true, deletedCount: 1 }),
	find: () => ({ toArray: async () => [{ _id: 'k1', value: 'v3' }] })
})

const METHOD_NAMES = ['findOne', 'updateOne', 'deleteOne', 'find']

const throwsInvalidCollection = (collection) =>
	assert.throws(() => new MongoKeyValueStore(collection), (err) => err && err.code === 'config/invalid-mongo-collection')

test('fix2295 control: lawful collection functions still serve get and list', async () => {
	const collection = lawfulCollection()
	for (const name of METHOD_NAMES) {
		collection[name].acknowledged = true
		collection[name].error = ''
	}
	const store = new MongoKeyValueStore(collection)
	assert.equal(await store.get('k1'), 'v3')
	assert.deepEqual(await store.list(''), ['k1'])
})

test('fix2295: a definitive field on any collection function refuses invalid-mongo-collection', () => {
	for (const name of METHOD_NAMES) {
		const byError = lawfulCollection()
		byError[name].error = 'function refused'
		throwsInvalidCollection(byError)
		const byAck = lawfulCollection()
		byAck[name].acknowledged = false
		throwsInvalidCollection(byAck)
	}
})

test('fix2295 contrast: a non-function collection method already refused invalid-mongo-collection', () => {
	const collection = lawfulCollection()
	collection.findOne = { error: 'function refused' }
	throwsInvalidCollection(collection)
})

test('fix2295: a throwing error getter on a collection function refuses instead of escaping raw', () => {
	const collection = lawfulCollection()
	Object.defineProperty(collection.find, 'error', {
		get() {
			throw new Error('getter boom')
		}
	})
	throwsInvalidCollection(collection)
})
