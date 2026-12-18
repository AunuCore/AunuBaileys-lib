// fix328-fix1217 — HB-1043 addendum 40: callBackend's
// post-race assimilation awaited outside the timeout race,
// so a backend answer whose `then` flipped to a
// never-settling function hung the call past the bound.
// The assimilation now races the same absolute deadline.
// The trial fails without the fix (it would pend past the
// watchdog); controls pin the bounded race and plain
// answers.

import assert from 'node:assert/strict'
import test from 'node:test'

import { RedisKeyValueStore } from '../dist/esm/store/auth-state.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('fix1217: a flipping thenable settles backend-failed inside the bound', async () => {
	let reads = 0
	const flip = {}
	Object.defineProperty(flip, 'then', { get() { reads += 1; return reads <= 2 ? undefined : function () { /* never settles */ } } })
	const client = {
		get: () => flip,
		set: async () => 'OK', del: async () => 1, keys: async () => []
	}
	const redis = new RedisKeyValueStore(client, 'auth:', 100)
	const verdict = await Promise.race([
		redis.get('k').then((v) => `resolved:${String(v)}`, (e) => `rejected:${e.code}`),
		sleep(700).then(() => 'PENDING-after-700ms')
	])
	assert.equal(verdict, 'rejected:auth-state/backend-failed')
	assert.ok(reads >= 3)
})

test('fix1217 control: a never-settling promise stays bounded by the race', async () => {
	const client = { get: () => new Promise(() => {}), set: async () => 'OK', del: async () => 1, keys: async () => [] }
	const redis = new RedisKeyValueStore(client, 'auth:', 100)
	const t0 = Date.now()
	await assert.rejects(() => redis.get('k'), (err) => err.code === 'auth-state/backend-failed')
	assert.ok(Date.now() - t0 < 500)
})

test('fix1217 control: a plain answer resolves', async () => {
	const client = { get: async () => 'val', set: async () => 'OK', del: async () => 1, keys: async () => [] }
	assert.equal(await new RedisKeyValueStore(client, 'auth:', 100).get('k'), 'val')
})
