// fix2297 (HB-1089 addendum 3): a lawful object-storage
// client whose getObject/putObject/deleteObject/listObjects
// functions carried a definitive refusal field was accepted
// and served reads/lists, though the function declared
// itself failed. Each function is now judged in the
// constructor snapshot with the same
// config/invalid-object-storage-client verdict a
// non-function already took. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ObjectStorageKeyValueStore } from '../dist/esm/store/auth-state.js'

const lawfulClient = () => ({
	getObject: async () => 'v5',
	putObject: async () => undefined,
	deleteObject: async () => undefined,
	listObjects: async () => ['auth:k1']
})

const METHOD_NAMES = ['getObject', 'putObject', 'deleteObject', 'listObjects']

const throwsInvalidClient = (client) =>
	assert.throws(
		() => new ObjectStorageKeyValueStore(client),
		(err) => err && err.code === 'config/invalid-object-storage-client'
	)

test('fix2297 control: lawful client functions still serve get and list', async () => {
	const client = lawfulClient()
	for (const name of METHOD_NAMES) {
		client[name].acknowledged = true
		client[name].error = ''
	}
	const store = new ObjectStorageKeyValueStore(client)
	assert.equal(await store.get('k1'), 'v5')
	assert.deepEqual(await store.list(''), ['k1'])
})

test('fix2297: a definitive field on any client function refuses invalid-object-storage-client', () => {
	for (const name of METHOD_NAMES) {
		const byError = lawfulClient()
		byError[name].error = 'function refused'
		throwsInvalidClient(byError)
		const byAck = lawfulClient()
		byAck[name].acknowledged = false
		throwsInvalidClient(byAck)
	}
})

test('fix2297 contrast: a non-function client method already refused invalid-object-storage-client', () => {
	const client = lawfulClient()
	client.getObject = { error: 'function refused' }
	throwsInvalidClient(client)
})

test('fix2297: a throwing error getter on a client function refuses instead of escaping raw', () => {
	const client = lawfulClient()
	Object.defineProperty(client.listObjects, 'error', {
		get() {
			throw new Error('getter boom')
		}
	})
	throwsInvalidClient(client)
})
