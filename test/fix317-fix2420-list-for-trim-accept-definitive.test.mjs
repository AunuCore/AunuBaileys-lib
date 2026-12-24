// fix2420 (HB-1015 addendum 142): a lawful listForTrim
// accept function carrying a definitive field was
// accepted and used to choose trim keys on the SQL,
// Mongo, Redis and object-storage backends, and an
// error-only accept escaped as a raw TypeError. The head
// of each listForTrim now refuses the structured
// corrupt-record verdict before any backend call. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	MongoKeyValueStore,
	ObjectStorageKeyValueStore,
	RedisKeyValueStore,
	SqlKeyValueStore
} from '../dist/esm/store/auth-state.js'

const acceptWith = (field, value) => {
	const accept = () => true
	accept[field] = value
	return accept
}

const corrupt = (err) => err && err.code === 'auth-state/corrupt-record'

const stores = () => {
	const calls = { sql: 0, mongo: 0, redis: 0, object: 0 }
	return {
		calls,
		sql: new SqlKeyValueStore(
			{
				execute: async () => undefined,
				query: async () => {
					calls.sql += 1
					return [{ k: 'p1' }, { k: 'p2' }]
				}
			},
			'sqlite'
		),
		mongo: new MongoKeyValueStore({
			findOne: async () => null,
			updateOne: async () => ({ acknowledged: true, matchedCount: 1 }),
			deleteOne: async () => ({ acknowledged: true, deletedCount: 1 }),
			find: () => {
				calls.mongo += 1
				return { toArray: async () => [{ _id: 'p1' }, { _id: 'p2' }] }
			}
		}),
		redis: new RedisKeyValueStore(
			{
				get: async () => null,
				set: async () => 'OK',
				del: async () => 1,
				keys: async () => {
					calls.redis += 1
					return ['auth:p1', 'auth:p2']
				}
			},
			'auth:'
		),
		object: new ObjectStorageKeyValueStore({
			getObject: async () => undefined,
			putObject: async () => undefined,
			deleteObject: async () => undefined,
			listObjects: async () => {
				calls.object += 1
				return ['auth:p1', 'auth:p2']
			}
		})
	}
}

for (const [field, value] of [
	['error', 'trim refused'],
	['errors', [{ message: 'failed' }]],
	['acknowledged', false]
]) {
	test(`fix2420: a definitive accept (${field}) refuses corrupt-record on every backend`, async () => {
		const { calls, sql, mongo, redis, object } = stores()
		const accept = acceptWith(field, value)
		await assert.rejects(sql.listForTrim('', accept), corrupt)
		await assert.rejects(mongo.listForTrim('', accept), corrupt)
		await assert.rejects(redis.listForTrim('', accept), corrupt)
		await assert.rejects(object.listForTrim('', accept), corrupt)
		assert.deepEqual(calls, { sql: 0, mongo: 0, redis: 0, object: 0 })
	})
}

test('fix2420 contrast: an error-only accept takes the structured verdict, not a raw TypeError', async () => {
	const { sql, mongo, redis, object } = stores()
	const accept = { error: 'trim refused' }
	await assert.rejects(sql.listForTrim('', accept), corrupt)
	await assert.rejects(mongo.listForTrim('', accept), corrupt)
	await assert.rejects(redis.listForTrim('', accept), corrupt)
	await assert.rejects(object.listForTrim('', accept), corrupt)
})

test('fix2420 control: a lawful accept still chooses the trim keys on every backend', async () => {
	const { sql, mongo, redis, object } = stores()
	for (const store of [sql, mongo, redis, object]) {
		const trim = await store.listForTrim('', () => true)
		assert.deepEqual(trim.keys, ['p1', 'p2'])
		assert.equal(trim.acceptedTotal, 2)
	}
})

test('fix2420 control: an empty definitive spelling on accept stays lawful', async () => {
	const { sql } = stores()
	const trim = await sql.listForTrim('', acceptWith('error', 0))
	assert.deepEqual(trim.keys, ['p1', 'p2'])
})
