// fix329-fix1313 — batch 3.0.29 item 46 (HB-1043 addendum 45):
// ObjectStorageKeyValueStore tracked its backend writes but
// never exposed drainBackendWrites, so the adapter could not
// hold its serialisation chain for a put that lost the
// backend-timeout race — the late put landed after clearAll
// and resurrected cleared credentials. The drain slot now
// exists, mirroring the SQL/Mongo/Redis backends.

import assert from 'node:assert/strict'
import test from 'node:test'

import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { normalizeCredentials } from '../dist/esm/kernel/session/creds.js'
import { InMemoryObjectStorageClient, ObjectStorageKeyValueStore, useObjectStorageAuthState } from '../dist/esm/store/auth-state.js'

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('fix1313: the store exposes the drain slot the adapter looks for', () => {
	const store = new ObjectStorageKeyValueStore(new InMemoryObjectStorageClient())
	assert.equal(typeof store.drainBackendWrites, 'function')
})

test('fix1313: a put that loses the timeout race cannot resurrect credentials after clearAll', async () => {
	const inner = new InMemoryObjectStorageClient()
	let slowPut = true
	const client = {
		getObject: (key) => inner.getObject(key),
		putObject: async (key, value) => {
			if (slowPut) {
				slowPut = false
				await sleep(250)
			}

			return inner.putObject(key, value)
		},
		deleteObject: (key) => inner.deleteObject(key),
		listObjects: (prefix) => inner.listObjects(prefix)
	}
	const auth = useObjectStorageAuthState(client, { backendTimeoutMs: 50 })
	const keepalive = setInterval(() => {}, 1000)
	try {
		// The save loses the 50 ms race and refuses; the put
		// is still in flight behind it.
		await assert.rejects(() => auth.credsStore.save(rawCreds()))
		// clearAll must wait the in-flight put out (the
		// drain), then delete what it landed — nothing may
		// reappear afterwards.
		await auth.clearAll()
		await sleep(400)
		assert.deepEqual(await inner.listObjects(''), [], 'no object survived clearAll')
		assert.equal(await auth.credsStore.load(), undefined, 'cleared credentials stay cleared')
	} finally {
		clearInterval(keepalive)
		auth.dispose()
	}
})

test('fix1313 control: an ordinary save/clear cycle still works', async () => {
	const auth = useObjectStorageAuthState(new InMemoryObjectStorageClient())
	await auth.credsStore.save(rawCreds())
	assert.equal((await auth.credsStore.load()).registrationId, 4242)
	await auth.clearAll()
	assert.equal(await auth.credsStore.load(), undefined)
	auth.dispose()
})
