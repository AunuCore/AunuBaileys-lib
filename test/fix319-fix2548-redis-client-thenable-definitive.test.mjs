// fix2548 (HB-1015 addendum 163): a lawful Redis
// client get/set/del/keys/scan answer carried by a
// custom (non-Promise) thenable with a definitive
// field still wrote and read values. Adoption ran
// the thenable's then()
// synchronously, dropping the field before the
// post-adoption judgement; the funnel now judges
// the answer carrier before adoption. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { RedisKeyValueStore } from '../dist/esm/store/auth-state.js'

const definitiveFields = [
	['error', 'redis unavailable'],
	['errors', [{ message: 'redis unavailable' }]],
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

const redisClient = (withScan = false) => {
	const rows = new Map()
	const armed = new Map()
	const answer = (method, value) => {
		const extra = armed.get(method)
		if (extra === undefined) {
			return Promise.resolve(value)
		}
		return carrier(value, extra[0], extra[1], extra[2])
	}
	const client = {
		rows,
		arm(method, field, value, kind) {
			armed.set(method, [field, value, kind])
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
	test(`fix2548: Redis set answer thenable with a definitive ${field} field refuses backend-failed`, async () => {
		const client = redisClient()
		client.arm('set', field, value)
		const store = new RedisKeyValueStore(client)
		await assert.rejects(store.set('a', '1'), backendFailed)
	})

	test(`fix2548: Redis get answer thenable with a definitive ${field} field refuses backend-failed`, async () => {
		const client = redisClient()
		const store = new RedisKeyValueStore(client)
		await store.set('a', '1')
		client.arm('get', field, value)
		await assert.rejects(store.get('a'), backendFailed)
	})

	test(`fix2548: Redis del answer thenable with a definitive ${field} field refuses backend-failed`, async () => {
		const client = redisClient()
		const store = new RedisKeyValueStore(client)
		await store.set('a', '1')
		client.arm('del', field, value)
		await assert.rejects(store.delete('a'), backendFailed)
	})

	test(`fix2548: Redis keys answer thenable with a definitive ${field} field refuses backend-failed`, async () => {
		const client = redisClient()
		const store = new RedisKeyValueStore(client)
		await store.set('a', '1')
		client.arm('keys', field, value)
		await assert.rejects(store.list(''), backendFailed)
	})

	test(`fix2548: Redis scan answer thenable with a definitive ${field} field refuses backend-failed`, async () => {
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

test('fix2548: a thenable fulfilling with a definitive Promise refuses backend-failed', async () => {
	const client = redisClient()
	const store = new RedisKeyValueStore(client)
	await store.set('a', '1')
	client.arm('get', 'error', 'unavailable', 'nested')
	await assert.rejects(store.get('a'), backendFailed)
})

test('fix2548: a thenable whose then function carries a definitive field refuses backend-failed', async () => {
	const client = redisClient()
	const store = new RedisKeyValueStore(client)
	await store.set('a', '1')
	client.arm('get', 'error', 'unavailable', 'then-fn')
	await assert.rejects(store.get('a'), backendFailed)
})

for (const [field, value] of emptySpellings) {
	test(`fix2548 control: empty spelling ${field}=${JSON.stringify(value)} on the answer thenable stays lawful`, async () => {
		const client = redisClient()
		const store = new RedisKeyValueStore(client)
		client.arm('set', field, value)
		await store.set('a', '1')
		client.arm('get', field, value)
		assert.equal(await store.get('a'), '1')
	})
}
