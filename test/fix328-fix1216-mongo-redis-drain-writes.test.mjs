// fix328-fix1216 — HB-1043 addendum 39: the Mongo and Redis
// backends had no write tracker and no drain slot, so a
// write that lost its timeout race landed after the delete
// behind it and resurrected the record (the addendum 24
// hazard, fixed only for SQL). Both backends now track
// raw write settlements and expose drainBackendWrites.
// Trials fail without the fix; controls pin fast writes.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MongoKeyValueStore, RedisKeyValueStore } from '../dist/esm/store/auth-state.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('fix1216: mongo drain waits out a write that lost its timeout race', async () => {
	const docs = new Map()
	const coll = {
		findOne: async (f) => (docs.has(f._id) ? { _id: f._id, value: docs.get(f._id) } : null),
		updateOne: async (f, u) => { if (f._id === 'slow') await sleep(350); docs.set(f._id, u.$set.value); return { acknowledged: true, matchedCount: 0, upsertedCount: 1 } },
		deleteOne: async (f) => { docs.delete(f._id); return { acknowledged: true, deletedCount: 1 } },
		find: () => ({ toArray: async () => [...docs.keys()].map((_id) => ({ _id })) })
	}
	const mongo = new MongoKeyValueStore(coll, 80)
	assert.equal(typeof mongo.drainBackendWrites, 'function')
	await assert.rejects(() => mongo.set('slow', 'V1'), (err) => err.code === 'auth-state/backend-failed')
	const t0 = Date.now()
	await mongo.drainBackendWrites()
	assert.ok(Date.now() - t0 >= 150, 'drain waited for the real settlement')
	assert.equal(await mongo.get('slow'), 'V1', 'the late write landed before the drain returned')
	await mongo.delete('slow')
	await sleep(50)
	assert.equal(await mongo.get('slow'), undefined, 'the delete behind the drain is final')
})

test('fix1216: redis drain waits out a write that lost its timeout race', async () => {
	const kv = new Map()
	const client = {
		get: async (k) => (kv.has(k) ? kv.get(k) : null),
		set: async (k, v) => { if (k.endsWith('slow')) await sleep(350); kv.set(k, v); return 'OK' },
		del: async (k) => (kv.delete(k) ? 1 : 0),
		keys: async () => [...kv.keys()]
	}
	const redis = new RedisKeyValueStore(client, 'auth:', 80)
	assert.equal(typeof redis.drainBackendWrites, 'function')
	await assert.rejects(() => redis.set('slow', 'V1'), (err) => err.code === 'auth-state/backend-failed')
	const t0 = Date.now()
	await redis.drainBackendWrites()
	assert.ok(Date.now() - t0 >= 150, 'drain waited for the real settlement')
	assert.equal(await redis.get('slow'), 'V1')
	await redis.delete('slow')
	await sleep(50)
	assert.equal(await redis.get('slow'), undefined)
})

test('fix1216 control: fast writes delete cleanly on both backends', async () => {
	const docs = new Map()
	const mongo = new MongoKeyValueStore({
		findOne: async (f) => (docs.has(f._id) ? { _id: f._id, value: docs.get(f._id) } : null),
		updateOne: async (f, u) => { docs.set(f._id, u.$set.value); return { acknowledged: true, matchedCount: 0, upsertedCount: 1 } },
		deleteOne: async (f) => { docs.delete(f._id); return { acknowledged: true, deletedCount: 1 } },
		find: () => ({ toArray: async () => [...docs.keys()].map((_id) => ({ _id })) })
	}, 1000)
	await mongo.set('fast', 'V2')
	await mongo.delete('fast')
	assert.equal(await mongo.get('fast'), undefined)

	const kv = new Map()
	const redis = new RedisKeyValueStore({
		get: async (k) => (kv.has(k) ? kv.get(k) : null),
		set: async (k, v) => { kv.set(k, v); return 'OK' },
		del: async (k) => (kv.delete(k) ? 1 : 0),
		keys: async () => [...kv.keys()]
	}, 'auth:', 1000)
	await redis.set('fast', 'V2')
	await redis.delete('fast')
	assert.equal(await redis.get('fast'), undefined)
})
