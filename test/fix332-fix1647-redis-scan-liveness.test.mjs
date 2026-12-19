// fix332-fix1647-redis-scan-liveness — HB-1004
// addendum 388 (batch 3.0.32 item 79): the optional
// Redis `scan` slot was judged by typeof alone, but
// its presence selects the enumeration strategy
// (SCAN replaces KEYS) — a revoked callable passed
// construction, installed the SCAN path, and failed
// every list() backend-failed forever while the
// healthy keys path was never tried again. A
// present-but-dead scan now takes the same
// invalid-redis-client config verdict as a
// non-function one.

import assert from 'node:assert/strict'
import test from 'node:test'

import { RedisKeyValueStore } from '../dist/esm/store/auth-state.js'

const revokedFn = () => {
	const { proxy, revoke } = Proxy.revocable(() => {}, {})
	revoke()
	return proxy
}

const baseClient = (overrides = {}) => ({
	get: async () => undefined,
	set: async () => 'OK',
	del: async () => 1,
	keys: async () => ['auth:creds'],
	...overrides
})

test('control: without scan the KEYS path enumerates', async () => {
	let keysCalls = 0
	const store = new RedisKeyValueStore(
		baseClient({
			keys: async () => {
				keysCalls += 1
				return ['auth:creds']
			}
		}),
		'auth:',
		1000
	)
	assert.deepEqual(await store.list(''), ['creds'])
	assert.equal(keysCalls, 1)
})

test('control: a live scan constructs and enumerates through SCAN', async () => {
	let scanCalls = 0
	const store = new RedisKeyValueStore(
		baseClient({
			scan: async () => {
				scanCalls += 1
				return ['0', ['auth:creds']]
			}
		}),
		'auth:',
		1000
	)
	assert.deepEqual(await store.list(''), ['creds'])
	assert.equal(scanCalls, 1)
})

test('a revoked scan is refused at construction like a non-function one', () => {
	assert.throws(
		() => new RedisKeyValueStore(baseClient({ scan: revokedFn() }), 'auth:', 1000),
		(err) => err?.code === 'config/invalid-redis-client'
	)
})

test('control: a non-function scan keeps the same config verdict', () => {
	assert.throws(
		() => new RedisKeyValueStore(baseClient({ scan: 'scan' }), 'auth:', 1000),
		(err) => err?.code === 'config/invalid-redis-client'
	)
})
