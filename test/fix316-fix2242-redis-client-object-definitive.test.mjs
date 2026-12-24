// fix2242 (HB-1015 addendum 127): a lawful redis client
// object carrying a definitive refusal field beside its
// get/set/del/keys methods still served key enumeration,
// though the backend declared itself failed. The client
// object is now judged in the constructor snapshot with
// the same config/invalid-redis-client verdict an
// error-only client already took. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { RedisKeyValueStore } from '../dist/esm/store/auth-state.js'

const lawfulClient = (extra = {}) => ({
	get: async () => 'v1',
	set: async () => 'OK',
	del: async () => 1,
	keys: async () => ['auth:p1'],
	...extra
})

const throwsInvalidClient = (client) =>
	assert.throws(() => new RedisKeyValueStore(client), (err) => err && err.code === 'config/invalid-redis-client')

test('fix2242 control: a lawful client object still serves get and list', async () => {
	const store = new RedisKeyValueStore(lawfulClient({ acknowledged: true, error: '' }))
	assert.equal(await store.get('p1'), 'v1')
	assert.deepEqual(await store.list(''), ['p1'])
})

test('fix2242: a definitive field beside lawful client methods refuses invalid-redis-client', () => {
	throwsInvalidClient(lawfulClient({ acknowledged: false }))
	throwsInvalidClient(lawfulClient({ error: 'client refused' }))
})

test('fix2242 contrast: an error-only client already refused invalid-redis-client', () => {
	throwsInvalidClient({ error: 'client refused' })
	throwsInvalidClient({})
})

test('fix2242: a throwing error getter on the client refuses instead of escaping raw', () => {
	const client = lawfulClient()
	Object.defineProperty(client, 'error', {
		get() {
			throw new Error('getter boom')
		}
	})
	throwsInvalidClient(client)
})
