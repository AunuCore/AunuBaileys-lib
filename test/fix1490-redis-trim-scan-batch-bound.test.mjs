// fix1490-redis-trim-scan-batch-bound.test.mjs — HB-982
// addendum 185 (batch 3.0.31 item 22): Redis listForTrim
// capped its SCAN walk at 1_000_000 batches (the entry-walk
// constant misused as a batch bound) while list() caps at
// 50_000 — a cycling cursor with empty batches burned a
// million round-trips inside every collection save. The
// trim walk now takes the same 50_000 batch bound and stops
// on a cursor that answers itself.

import assert from 'node:assert/strict'
import test from 'node:test'

import { RedisKeyValueStore } from '../dist/esm/store/auth-state.js'

test('a cycling cursor stops at once, truncated', async () => {
	let scanCalls = 0
	const client = {
		get: async () => null,
		set: async () => 'OK',
		del: async () => 1,
		keys: async () => [],
		scan: async () => {
			scanCalls += 1
			return ['7', []]
		}
	}
	const redis = new RedisKeyValueStore(client, 'auth:')
	const trim = await redis.listForTrim('session:', () => true)
	assert.equal(trim.truncated, true)
	assert.equal(trim.keys.length, 0)
	assert.ok(scanCalls <= 3, `cycling cursor must stop immediately (scanCalls=${scanCalls})`)
})

test('list() refuses a cycling cursor structured', async () => {
	const client = {
		get: async () => null,
		set: async () => 'OK',
		del: async () => 1,
		keys: async () => [],
		scan: async () => ['7', []]
	}
	const redis = new RedisKeyValueStore(client, 'auth:')
	await assert.rejects(redis.list('session:'), (err) => err && err.code === 'auth-state/corrupt-record')
})

test('control: a terminating scan answers normally', async () => {
	let calls = 0
	const client = {
		get: async () => null,
		set: async () => 'OK',
		del: async () => 1,
		keys: async () => [],
		scan: async (cursor) => {
			calls += 1
			return cursor === '0' ? ['9', ['auth:session:a', 'auth:session:b']] : ['0', ['auth:session:c']]
		}
	}
	const redis = new RedisKeyValueStore(client, 'auth:')
	const trim = await redis.listForTrim('session:', () => true)
	assert.deepEqual(trim.keys, ['session:a', 'session:b', 'session:c'])
	assert.equal(trim.acceptedTotal, 3)
	assert.equal(trim.truncated, false)
	assert.equal(calls, 2)
})
