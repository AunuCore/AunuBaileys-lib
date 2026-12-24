// fix2296 (HB-1015 addendum 133): a lawful redis client
// whose get/set/del/keys/scan functions carried a
// definitive refusal field was accepted and served
// reads/lists, though the function declared itself failed.
// Each function is now judged in the constructor snapshot
// with the same config/invalid-redis-client verdict a
// non-function already took. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { RedisKeyValueStore } from '../dist/esm/store/auth-state.js'

const lawfulClient = () => ({
	get: async () => 'v4',
	set: async () => 'OK',
	del: async () => 1,
	keys: async () => ['auth:k1'],
	scan: async () => ['0', ['auth:k1']]
})

const METHOD_NAMES = ['get', 'set', 'del', 'keys', 'scan']

const throwsInvalidClient = (client) =>
	assert.throws(() => new RedisKeyValueStore(client), (err) => err && err.code === 'config/invalid-redis-client')

test('fix2296 control: lawful client functions still serve get and list', async () => {
	const client = lawfulClient()
	for (const name of METHOD_NAMES) {
		client[name].acknowledged = true
		client[name].error = ''
	}
	const store = new RedisKeyValueStore(client)
	assert.equal(await store.get('k1'), 'v4')
	assert.deepEqual(await store.list(''), ['k1'])
})

test('fix2296: a definitive field on any client function refuses invalid-redis-client', () => {
	for (const name of METHOD_NAMES) {
		const byError = lawfulClient()
		byError[name].error = 'function refused'
		throwsInvalidClient(byError)
		const byAck = lawfulClient()
		byAck[name].acknowledged = false
		throwsInvalidClient(byAck)
	}
})

test('fix2296 contrast: a non-function client method already refused invalid-redis-client', () => {
	const client = lawfulClient()
	client.get = { error: 'function refused' }
	throwsInvalidClient(client)
	const badScan = lawfulClient()
	badScan.scan = { error: 'function refused' }
	throwsInvalidClient(badScan)
})

test('fix2296: a throwing error getter on a client function refuses instead of escaping raw', () => {
	const client = lawfulClient()
	Object.defineProperty(client.scan, 'error', {
		get() {
			throw new Error('getter boom')
		}
	})
	throwsInvalidClient(client)
})
