// Item 131 (HB-1043 add. 38): directly constructed
// Sql/Mongo/Redis stores accepted backendTimeoutMs outside
// the timer domain — NaN/-5/1.5/0 clamped every backend
// call to ~1 ms. The constructors now validate the domain.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MongoKeyValueStore, RedisKeyValueStore, SqlKeyValueStore } from '../dist/esm/store/index.js'

const sqlClient = { execute: async () => undefined, query: async () => [] }
const mongoCollection = {
	findOne: async () => null,
	updateOne: async () => ({ acknowledged: true, matchedCount: 0, upsertedCount: 1 }),
	deleteOne: async () => ({ acknowledged: true, deletedCount: 0 }),
	find: () => ({ toArray: async () => [] })
}
const redisClient = { get: async () => null, set: async () => 'OK', del: async () => 0, keys: async () => [] }

test('item 131: out-of-domain backendTimeoutMs refuses at direct construction', () => {
	for (const bad of [Number.NaN, -5, 1.5, 0, 2_147_483_648]) {
		const hasCode = (error) => error?.code === 'config/invalid-backend-timeout'
		assert.throws(() => new SqlKeyValueStore(sqlClient, 'sqlite', 'auth_state', bad), hasCode, `sql timeout ${bad}`)
		assert.throws(() => new MongoKeyValueStore(mongoCollection, bad), hasCode, `mongo timeout ${bad}`)
		assert.throws(() => new RedisKeyValueStore(redisClient, 'auth:', bad), hasCode, `redis timeout ${bad}`)
	}

	assert.ok(new SqlKeyValueStore(sqlClient, 'sqlite', 'auth_state', 5000))
	assert.ok(new MongoKeyValueStore(mongoCollection, 5000))
	assert.ok(new RedisKeyValueStore(redisClient, 'auth:', 5000))
})
