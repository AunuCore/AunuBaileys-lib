// fix328-fix1233-object-storage-auth.test.mjs — batch
// 3.0.28 G1 item 67 (HB-1089): no object-storage
// (S3/R2/D1-class) auth-state backend was allocated —
// the spec covered file/SQLite/Mongo/Redis only. The
// object-storage backend now exists behind a minimal
// host-injected object client port (get/put/delete/list
// by key prefix) with the same AuthKeyValueStore
// contract as every sibling backend; the in-tree
// in-memory object client proves the contract offline.
// Consistency semantics are recorded in spec: a single
// object put is the atomic unit, there is no multi-key
// transaction and no cross-process lock.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ConfigError } from '../dist/esm/kernel/errors.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { normalizeCredentials } from '../dist/esm/kernel/session/creds.js'
import {
	InMemoryObjectStorageClient,
	ObjectStorageKeyValueStore,
	useObjectStorageAuthState
} from '../dist/esm/store/auth-state.js'

const rawCreds = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return normalizeCredentials({
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net' }
	})
}

test('fix1233: creds round-trip through the object-storage backend', async () => {
	const client = new InMemoryObjectStorageClient()
	const auth = useObjectStorageAuthState(client)
	const creds = rawCreds()
	await auth.credsStore.save(creds)
	const loaded = await auth.credsStore.load()
	assert.ok(loaded !== undefined)
	assert.equal(loaded.registrationId, 4242)
	assert.ok(Buffer.from(loaded.identityKey.privateKey).equals(Buffer.from(creds.identityKey.privateKey)))
	// The object keys carry the backend prefix, nothing
	// lands outside it.
	const keys = await client.listObjects('')
	assert.ok(keys.length >= 1)
	assert.ok(keys.every((key) => key.startsWith('auth:')), keys.join(','))
	auth.dispose()
})

test('fix1233: two namespaces on one bucket stay isolated', async () => {
	const client = new InMemoryObjectStorageClient()
	const storeA = new ObjectStorageKeyValueStore(client, 'auth-a:')
	const storeB = new ObjectStorageKeyValueStore(client, 'auth-b:')
	await storeA.set('creds', 'a-value')
	await storeB.set('creds', 'b-value')
	assert.equal(await storeA.get('creds'), 'a-value')
	assert.equal(await storeB.get('creds'), 'b-value')
	assert.deepEqual(await storeA.list(''), ['creds'])
	await storeA.delete('creds')
	assert.equal(await storeA.get('creds'), undefined)
	assert.equal(await storeB.get('creds'), 'b-value')
})

test('fix1233: a malformed object client is refused at construction, structured', () => {
	for (const bad of [undefined, null, {}, { getObject: async () => undefined }]) {
		assert.throws(
			() => new ObjectStorageKeyValueStore(bad),
			(err) => err instanceof ConfigError,
			String(bad)
		)
	}
})

test('fix1233: a backend read answering a non-string is refused, not leaked as a stored value', async () => {
	const client = new InMemoryObjectStorageClient()
	const store = new ObjectStorageKeyValueStore(client)
	await client.putObject('auth:creds', 'stored')
	assert.equal(await store.get('creds'), 'stored')
	const lyingClient = {
		getObject: async () => 42,
		putObject: async () => {},
		deleteObject: async () => {},
		listObjects: async () => []
	}
	const lyingStore = new ObjectStorageKeyValueStore(lyingClient)
	await assert.rejects(() => lyingStore.get('creds'), (err) => typeof err?.code === 'string')
})
