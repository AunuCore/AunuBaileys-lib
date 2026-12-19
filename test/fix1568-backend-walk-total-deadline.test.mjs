// fix1568-backend-walk-total-deadline.test.mjs — HB-1043
// addendum 52 (batch 3.0.31 item 100): Mongo/Redis list walks
// bounded each step by the full backendTimeoutMs, so a
// slow-drip server (each step just under the bound) held
// list() for steps × latency with no total deadline. Walks
// now run under one absolute deadline from the walk's start;
// a walk out of budget refuses auth-state/backend-failed.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MongoKeyValueStore, RedisKeyValueStore } from '../dist/esm/store/auth-state.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const DOCS = ['x:a', 'x:b', 'x:c', 'x:d', 'x:e', 'x:f']

const mkMongo = (perDocMs, docs) => {
	let i = 0
	return {
		findOne: async () => null,
		updateOne: async () => ({ acknowledged: true }),
		deleteOne: async () => ({ acknowledged: true }),
		find: () => ({
			next: async () => {
				await sleep(perDocMs)
				if (i >= docs.length) return null
				const d = docs[i]
				i += 1
				return { _id: d }
			},
			close: async () => {}
		})
	}
}

test('mongo: a slow-drip cursor hits the total deadline', async () => {
	const mongo = new MongoKeyValueStore(mkMongo(50, DOCS), 120)
	const started = Date.now()
	await assert.rejects(mongo.list('x:'), (err) => err && err.code === 'auth-state/backend-failed')
	assert.ok(Date.now() - started < 400, 'the walk must stop near the 120ms total bound, not drip to 300ms+')
})

test('mongo control: one slow step still refuses per-step; a fast walk answers', async () => {
	const slow = new MongoKeyValueStore(mkMongo(200, DOCS), 120)
	await assert.rejects(slow.list('x:'), (err) => err && err.code === 'auth-state/backend-failed')
	const fast = new MongoKeyValueStore(mkMongo(1, DOCS), 5_000)
	assert.deepEqual(await fast.list('x:'), DOCS)
})

test('redis: a slow-drip SCAN hits the total deadline', async () => {
	let batch = 0
	const client = {
		get: async () => null,
		set: async () => 'OK',
		del: async () => 1,
		keys: async () => [],
		scan: async () => {
			await sleep(50)
			batch += 1
			if (batch >= 6) return ['0', [`auth:x:k${batch}`]]
			return [String(batch), [`auth:x:k${batch}`]]
		}
	}
	const redis = new RedisKeyValueStore(client, 'auth:', 120)
	const started = Date.now()
	await assert.rejects(redis.list('x:'), (err) => err && err.code === 'auth-state/backend-failed')
	assert.ok(Date.now() - started < 400, 'the walk must stop near the 120ms total bound')
})

test('redis control: a fast SCAN answers normally', async () => {
	let batch = 0
	const client = {
		get: async () => null,
		set: async () => 'OK',
		del: async () => 1,
		keys: async () => [],
		scan: async () => {
			batch += 1
			if (batch >= 3) return ['0', [`auth:x:k${batch}`]]
			return [String(batch), [`auth:x:k${batch}`]]
		}
	}
	const redis = new RedisKeyValueStore(client, 'auth:', 5_000)
	assert.deepEqual(await redis.list('x:'), ['x:k1', 'x:k2', 'x:k3'])
})
