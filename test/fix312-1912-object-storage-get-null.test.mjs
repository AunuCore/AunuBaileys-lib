// fix1912 (HB-1015 addendum 71): ObjectStorageKeyValueStore.get
// read a null getObject answer as absent, starting fresh pairing
// over a healthy account. Only undefined is absent now; null
// refuses as a corrupt record, like false. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { InMemoryObjectStorageClient, ObjectStorageKeyValueStore } from '../dist/esm/store/auth-state.js'

const storeAnswering = (answer) => {
	const inner = new InMemoryObjectStorageClient()
	return new ObjectStorageKeyValueStore({
		getObject: async () => answer,
		putObject: (key, value) => inner.putObject(key, value),
		deleteObject: (key) => inner.deleteObject(key),
		listObjects: (prefix) => inner.listObjects(prefix)
	})
}

for (const answer of [null, false]) {
	test(`fix1912: a getObject answer of ${String(answer)} refuses corrupt-record`, async () => {
		await assert.rejects(storeAnswering(answer).get('creds'), (err) => err.code === 'auth-state/corrupt-record')
	})
}

test('fix1912 control: undefined stays absent and a stored string still reads', async () => {
	assert.equal(await storeAnswering(undefined).get('creds'), undefined)
	const store = new ObjectStorageKeyValueStore(new InMemoryObjectStorageClient())
	await store.set('creds', 'value')
	assert.equal(await store.get('creds'), 'value')
})
