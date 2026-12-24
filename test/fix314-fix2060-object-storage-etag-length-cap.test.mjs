// fix2060 (HB-982 addendum 238): the object-storage backend
// accepted a megabyte ETag ack as landed and scanned it whole
// on every set. The ack is now length-capped before the
// whitespace scan. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ObjectStorageKeyValueStore } from '../dist/esm/store/auth-state.js'

const storeWithAck = (ack) =>
	new ObjectStorageKeyValueStore({
		getObject: async () => undefined,
		putObject: async () => ack,
		deleteObject: async () => true,
		listObjects: async () => []
	})

test('fix2060: an overlong ETag ack is not landed', async () => {
	await assert.rejects(storeWithAck('e'.repeat(1025)).set('creds', 'value'), (err) => err.code === 'auth-state/write-failed')
	await assert.rejects(storeWithAck('e'.repeat(1_000_000)).set('creds', 'value'), (err) => err.code === 'auth-state/write-failed')
})

test('fix2060 control: a short ETag and a void ack still land', async () => {
	await storeWithAck('"abc123"').set('creds', 'value')
	await storeWithAck('e'.repeat(1024)).set('creds', 'value')
	await storeWithAck(undefined).set('creds', 'value')
	await assert.rejects(storeWithAck('').set('creds', 'value'), (err) => err.code === 'auth-state/write-failed')
})
