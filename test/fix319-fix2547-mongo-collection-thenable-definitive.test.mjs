// fix2547 (HB-1015 addendum 162): a lawful Mongo
// collection findOne/updateOne/deleteOne/find-toArray
// answer carried by a custom (non-Promise)
// thenable with a definitive field still stored, read, and
// enumerated keys. Adoption ran the thenable's then()
// synchronously, dropping the field before the
// post-adoption judgement; the funnel now judges
// the answer carrier before adoption. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MongoKeyValueStore } from '../dist/esm/store/auth-state.js'

const definitiveFields = [
	['error', 'mongo unavailable'],
	['errors', [{ message: 'mongo unavailable' }]],
	['acknowledged', false]
]

const emptySpellings = [
	['error', 0],
	['error', ''],
	['errors', []],
	['acknowledged', true]
]

// A custom thenable whose then() deletes its definitive
// field before resolving: the field is present on the
// answer as returned, gone by the time adoption settles,
// so only a judgement before adoption can see it.
const carrier = (value, field, extra, kind) => {
	if (kind === 'nested') {
		return {
			then(resolve) {
				const inner = Promise.resolve(value)
				inner[field] = extra
				resolve(inner)
			}
		}
	}
	if (kind === 'then-fn') {
		const then = (resolve) => resolve(value)
		then[field] = extra
		return { then }
	}
	const answer = {
		then(resolve) {
			delete answer[field]
			resolve(value)
		}
	}
	answer[field] = extra
	return answer
}

const collection = () => {
	const docs = new Map()
	const armed = new Map()
	const answer = (method, value) => {
		const extra = armed.get(method)
		if (extra === undefined) {
			return Promise.resolve(value)
		}
		return carrier(value, extra[0], extra[1], extra[2])
	}
	return {
		docs,
		arm(method, field, value, kind) {
			armed.set(method, [field, value, kind])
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
	test(`fix2547: Mongo updateOne answer thenable with a definitive ${field} field refuses backend-failed`, async () => {
		const coll = collection()
		coll.arm('updateOne', field, value)
		const store = new MongoKeyValueStore(coll)
		await assert.rejects(store.set('a', '1'), backendFailed)
	})

	test(`fix2547: Mongo findOne answer thenable with a definitive ${field} field refuses backend-failed`, async () => {
		const coll = collection()
		const store = new MongoKeyValueStore(coll)
		await store.set('a', '1')
		coll.arm('findOne', field, value)
		await assert.rejects(store.get('a'), backendFailed)
	})

	test(`fix2547: Mongo deleteOne answer thenable with a definitive ${field} field refuses backend-failed`, async () => {
		const coll = collection()
		const store = new MongoKeyValueStore(coll)
		await store.set('a', '1')
		coll.arm('deleteOne', field, value)
		await assert.rejects(store.delete('a'), backendFailed)
	})

	test(`fix2547: Mongo find toArray answer thenable with a definitive ${field} field refuses backend-failed`, async () => {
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

test('fix2547: a thenable fulfilling with a definitive Promise refuses backend-failed', async () => {
	const coll = collection()
	const store = new MongoKeyValueStore(coll)
	await store.set('a', '1')
	coll.arm('findOne', 'error', 'unavailable', 'nested')
	await assert.rejects(store.get('a'), backendFailed)
})

test('fix2547: a thenable whose then function carries a definitive field refuses backend-failed', async () => {
	const coll = collection()
	const store = new MongoKeyValueStore(coll)
	await store.set('a', '1')
	coll.arm('findOne', 'error', 'unavailable', 'then-fn')
	await assert.rejects(store.get('a'), backendFailed)
})

for (const [field, value] of emptySpellings) {
	test(`fix2547 control: empty spelling ${field}=${JSON.stringify(value)} on the answer thenable stays lawful`, async () => {
		const coll = collection()
		const store = new MongoKeyValueStore(coll)
		coll.arm('updateOne', field, value)
		await store.set('a', '1')
		coll.arm('findOne', field, value)
		assert.equal(await store.get('a'), '1')
	})
}
