// fix2243 (HB-1089 addendum 2): a lawful object-storage
// client object carrying a definitive refusal field beside
// its getObject/putObject/deleteObject/listObjects methods
// still served key enumeration, though the backend declared
// itself failed. The client object is now judged in the
// constructor snapshot with the same
// config/invalid-object-storage-client verdict an error-only
// client already took. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ObjectStorageKeyValueStore } from '../dist/esm/store/auth-state.js'

const lawfulClient = (extra = {}) => ({
	getObject: async () => 'v1',
	putObject: async () => undefined,
	deleteObject: async () => undefined,
	listObjects: async () => ['auth:p1'],
	...extra
})

const throwsInvalidClient = (client) =>
	assert.throws(
		() => new ObjectStorageKeyValueStore(client),
		(err) => err && err.code === 'config/invalid-object-storage-client'
	)

test('fix2243 control: a lawful client object still serves get and list', async () => {
	const store = new ObjectStorageKeyValueStore(lawfulClient({ acknowledged: true, error: '' }))
	assert.equal(await store.get('p1'), 'v1')
	assert.deepEqual(await store.list(''), ['p1'])
})

test('fix2243: a definitive field beside lawful client methods refuses invalid-object-storage-client', () => {
	throwsInvalidClient(lawfulClient({ acknowledged: false }))
	throwsInvalidClient(lawfulClient({ error: 'client refused' }))
})

test('fix2243 contrast: an error-only client already refused invalid-object-storage-client', () => {
	throwsInvalidClient({ error: 'client refused' })
	throwsInvalidClient({})
})

test('fix2243: a throwing error getter on the client refuses instead of escaping raw', () => {
	const client = lawfulClient()
	Object.defineProperty(client, 'error', {
		get() {
			throw new Error('getter boom')
		}
	})
	throwsInvalidClient(client)
})
