// fix329-fix1312 — batch 3.0.29 item 45 (HB-1015 addendum 41):
// the object-storage ack gate accepted failure answers as
// landed — a delete acked false (the backend stating it did
// not delete) resolved as deleted, and a put acked with any
// string at all, including '', resolved as stored. Only a
// void ack, an explicit true, or a non-empty ETag-shaped
// string reads as landed now (the Redis/Mongo verdict class).

import assert from 'node:assert/strict'
import test from 'node:test'

import { InMemoryObjectStorageClient, ObjectStorageKeyValueStore } from '../dist/esm/store/auth-state.js'

const isWriteFailed = (err) => err?.code === 'auth-state/write-failed'

const clientWith = (overrides) => {
	const inner = new InMemoryObjectStorageClient()
	return {
		getObject: (key) => inner.getObject(key),
		putObject: (key, value) => inner.putObject(key, value),
		deleteObject: (key) => inner.deleteObject(key),
		listObjects: (prefix) => inner.listObjects(prefix),
		...overrides
	}
}

test('fix1312: a delete acked false refuses instead of resolving as deleted', async () => {
	const client = clientWith({ deleteObject: async () => false })
	const store = new ObjectStorageKeyValueStore(client)
	await store.set('creds', 'value')
	await assert.rejects(() => store.delete('creds'), isWriteFailed)
	assert.equal(await store.get('creds'), 'value', 'the object is still there — the refusal is honest')
})

test('fix1312: a put acked with an empty string refuses instead of resolving as stored', async () => {
	const client = clientWith({ putObject: async () => '' })
	const store = new ObjectStorageKeyValueStore(client)
	await assert.rejects(() => store.set('creds', 'value'), isWriteFailed)
})

test('fix1312: a put acked with whitespace refuses', async () => {
	const client = clientWith({ putObject: async () => 'not an etag' })
	const store = new ObjectStorageKeyValueStore(client)
	await assert.rejects(() => store.set('creds', 'value'), isWriteFailed)
})

test('fix1312 control: void acks, a true delete ack and an ETag put ack still land', async () => {
	const voidStore = new ObjectStorageKeyValueStore(new InMemoryObjectStorageClient())
	await voidStore.set('creds', 'value')
	assert.equal(await voidStore.get('creds'), 'value')
	await voidStore.delete('creds')
	assert.equal(await voidStore.get('creds'), undefined)

	const inner = new InMemoryObjectStorageClient()
	const acked = new ObjectStorageKeyValueStore({
		getObject: (key) => inner.getObject(key),
		putObject: async (key, value) => {
			await inner.putObject(key, value)
			return '"d41d8cd98f00b204e9800998ecf8427e"'
		},
		deleteObject: async (key) => {
			await inner.deleteObject(key)
			return true
		},
		listObjects: (prefix) => inner.listObjects(prefix)
	})
	await acked.set('creds', 'value')
	assert.equal(await acked.get('creds'), 'value')
	await acked.delete('creds')
	assert.equal(await acked.get('creds'), undefined)
})
