// fix2478 (HB-1015 addendum 149): a lawful Redis
// client get/set/del/keys/scan answer Promise carrying
// a definitive field on the Promise object itself
// still wrote and read values. The callBackend funnel
// the Redis store rides now judges the answer
// carrier. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { RedisKeyValueStore } from '../dist/esm/store/auth-state.js'

const definitiveFields = [
	['error', 'redis unavailable'],
	['errors', [{ message: 'redis unavailable' }]],
	['acknowledged', false]
]

const redisClient = (withScan = false) => {
	const rows = new Map()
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
	const client = {
		rows,
		arm(method, field, value) {
			armed.set(method, [field, value])
		},
		get(key) {
			return answer('get', rows.has(key) ? rows.get(key) : null)
		},
		set(key, value) {
			rows.set(key, value)
			return answer('set', 'OK')
		},
		del(key) {
			return answer('del', rows.delete(key) ? 1 : 0)
		},
		keys() {
			return answer('keys', [...rows.keys()])
		}
	}
	if (withScan) {
		client.scan = () => answer('scan', ['0', [...rows.keys()]])
	}
	return client
}

const backendFailed = (err) => err && err.code === 'auth-state/backend-failed'

for (const [field, value] of definitiveFields) {
	test(`fix2478: Redis set answer Promise with a definitive ${field} field refuses backend-failed`, async () => {
		const client = redisClient()
		client.arm('set', field, value)
		const store = new RedisKeyValueStore(client)
		await assert.rejects(store.set('a', '1'), backendFailed)
	})

	test(`fix2478: Redis get answer Promise with a definitive ${field} field refuses backend-failed`, async () => {
		const client = redisClient()
		const store = new RedisKeyValueStore(client)
		await store.set('a', '1')
		client.arm('get', field, value)
		await assert.rejects(store.get('a'), backendFailed)
	})

	test(`fix2478: Redis del answer Promise with a definitive ${field} field refuses backend-failed`, async () => {
		const client = redisClient()
		const store = new RedisKeyValueStore(client)
		await store.set('a', '1')
		client.arm('del', field, value)
		await assert.rejects(store.delete('a'), backendFailed)
	})

	test(`fix2478: Redis keys answer Promise with a definitive ${field} field refuses backend-failed`, async () => {
		const client = redisClient()
		const store = new RedisKeyValueStore(client)
		await store.set('a', '1')
		client.arm('keys', field, value)
		await assert.rejects(store.list(''), backendFailed)
	})

	test(`fix2478: Redis scan answer Promise with a definitive ${field} field refuses backend-failed`, async () => {
		const client = redisClient(true)
		const store = new RedisKeyValueStore(client)
		await store.set('a', '1')
		client.arm('scan', field, value)
		await assert.rejects(store.list(''), backendFailed)
	})
}

test('fix2478 control: lawful Redis answers still write and read back', async () => {
	const client = redisClient(true)
	const store = new RedisKeyValueStore(client)
	await store.set('a', '1')
	assert.equal(await store.get('a'), '1')
	assert.deepEqual(await store.list(''), ['a'])
	await store.delete('a')
	assert.equal(await store.get('a'), undefined)
})

test('fix2478 contrast: an error-only get answer keeps corrupt-record', async () => {
	const client = redisClient()
	client.get = () => Promise.resolve({ error: 'redis unavailable' })
	const store = new RedisKeyValueStore(client)
	await assert.rejects(store.get('a'), (err) => err && err.code === 'auth-state/corrupt-record')
})
