// fix1598-store-save-string-key.test.mjs — batch 3.0.32 item 30
// HB-975 addendum 91: MemoryCredsStore.save rebuilt a raw view
// and ran the normalization boundary over it, laundering
// base64-string key material that snapshotCredentials refuses
// on the very same object into a persisted valid pair.

import assert from 'node:assert/strict'
import test from 'node:test'

import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { MemoryCredsStore, normalizeCredentials, snapshotCredentials } from '../dist/esm/kernel/session/creds.js'

const hasCode = (code) => (err) => err && err.code === code

const credsBase = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return normalizeCredentials({
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 1234
	})
}

test('HB-975 add. 91: save refuses string key material with the snapshot verdict', async () => {
	const creds = credsBase()
	creds.identityKey = {
		publicKey: Buffer.from(creds.identityKey.publicKey).toString('base64'),
		privateKey: creds.identityKey.privateKey
	}
	assert.throws(() => snapshotCredentials(creds), hasCode('session/bad-credentials'))
	const store = new MemoryCredsStore()
	await assert.rejects(() => store.save(creds), hasCode('session/bad-credentials'))
	assert.equal(await store.load(), undefined)
})

test('HB-975 add. 91: save refuses a string adv secret and string ephemeral half', async () => {
	const withAdv = credsBase()
	withAdv.advSecretKey = Buffer.alloc(32, 9).toString('base64')
	await assert.rejects(() => new MemoryCredsStore().save(withAdv), hasCode('session/bad-credentials'))

	const ephemeral = generateX25519KeyPair()
	const withEphemeral = credsBase()
	withEphemeral.pairingCode = 'ABCD2345'
	withEphemeral.pairingEphemeralKeyPair = {
		publicKey: ephemeral.publicKey,
		privateKey: Buffer.from(ephemeral.privateKey).toString('base64')
	}
	await assert.rejects(() => new MemoryCredsStore().save(withEphemeral), hasCode('session/bad-credentials'))
})

test('HB-975 add. 91: genuine byte material still saves and loads', async () => {
	const store = new MemoryCredsStore()
	await store.save(credsBase())
	const loaded = await store.load()
	assert.ok(loaded)
	assert.equal(loaded.registrationId, 1234)
})
