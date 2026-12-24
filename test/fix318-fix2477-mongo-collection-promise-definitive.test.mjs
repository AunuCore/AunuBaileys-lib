// fix2477 (HB-1015 addendum 148): a lawful Mongo
// collection findOne/updateOne/deleteOne/find-toArray
// answer Promise carrying a definitive field on the
// Promise object itself still stored, read, and
// enumerated keys. The callBackend funnel the Mongo
// store rides now judges the answer carrier. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MongoKeyValueStore } from '../dist/esm/store/auth-state.js'

const definitiveFields = [
	['error', 'mongo unavailable'],
	['errors', [{ message: 'mongo unavailable' }]],
	['acknowledged', false]
]

const collection = () => {
	const docs = new Map()
	const armed = new Map()
	const answer = (method, value) => {
		const extra = armed.get(method)
		if (extra === undefined) {
			return Promise.resolve(value)
		}
		const carrier = Promise.resolve(value)
		carrier[extra[0]] = extra[1]
		return carrier
	}
	return {
		docs,
		arm(method, field, value) {
			armed.set(method, [field, value])
		},
		findOne(filter) {
			const doc = docs.get(filter._id)
			return answer('findOne', doc === undefined ? null : { _id: filter._id, value: doc })
		},
		updateOne(filter, update) {
			const existed = docs.has(filter._id)
			docs.set(filter._id, update.$set.value)
			return answer('updateOne', {
				acknowledged: true,
				matchedCount: existed ? 1 : 0,
				modifiedCount: existed ? 1 : 0,
				upsertedCount: existed ? 0 : 1
			})
		},
		deleteOne(filter) {
			const existed = docs.delete(filter._id)
			return answer('deleteOne', { acknowledged: true, deletedCount: existed ? 1 : 0 })
		},
		find() {
			return {
				toArray() {
					return answer('toArray', [...docs.keys()].map((_id) => ({ _id })))
				}
			}
		}
	}
}

const backendFailed = (err) => err && err.code === 'auth-state/backend-failed'

for (const [field, value] of definitiveFields) {
	test(`fix2477: Mongo updateOne answer Promise with a definitive ${field} field refuses backend-failed`, async () => {
		const coll = collection()
		coll.arm('updateOne', field, value)
		const store = new MongoKeyValueStore(coll)
		await assert.rejects(store.set('a', '1'), backendFailed)
	})

	test(`fix2477: Mongo findOne answer Promise with a definitive ${field} field refuses backend-failed`, async () => {
		const coll = collection()
		const store = new MongoKeyValueStore(coll)
		await store.set('a', '1')
		coll.arm('findOne', field, value)
		await assert.rejects(store.get('a'), backendFailed)
	})

	test(`fix2477: Mongo deleteOne answer Promise with a definitive ${field} field refuses backend-failed`, async () => {
		const coll = collection()
		const store = new MongoKeyValueStore(coll)
		await store.set('a', '1')
		coll.arm('deleteOne', field, value)
		await assert.rejects(store.delete('a'), backendFailed)
	})

	test(`fix2477: Mongo find toArray answer Promise with a definitive ${field} field refuses backend-failed`, async () => {
		const coll = collection()
		const store = new MongoKeyValueStore(coll)
		await store.set('a', '1')
		coll.arm('toArray', field, value)
		await assert.rejects(store.list(''), backendFailed)
	})
}

test('fix2477 control: lawful Mongo answers still store, read, and enumerate', async () => {
	const coll = collection()
	const store = new MongoKeyValueStore(coll)
	await store.set('a', '1')
	assert.equal(await store.get('a'), '1')
	assert.deepEqual(await store.list(''), ['a'])
	await store.delete('a')
	assert.equal(await store.get('a'), undefined)
})

test('fix2477 contrast: an error-only findOne answer keeps corrupt-record', async () => {
	const coll = collection()
	coll.findOne = () => Promise.resolve({ error: 'mongo unavailable' })
	const store = new MongoKeyValueStore(coll)
	await assert.rejects(store.get('a'), (err) => err && err.code === 'auth-state/corrupt-record')
})
