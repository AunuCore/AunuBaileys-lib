// fix325-coord4-snapshot-unknown-keys.test.mjs — batch
// 3.0.25 COORD4 item 305 (HB-729 addendum 28).
//
// snapshotCredentials dropped unknown top-level and pair
// keys in silence, and the store-load rebuild never let
// normalizeCredentials see a stored foreign key: a typo'd
// `mee` loaded as an unregistered identity. Both
// boundaries take the closed key set.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { generateX25519KeyPair, normalizeCredentials, snapshotCredentials } from '../dist/esm/kernel/session/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const isCode = (code) => (err) => err instanceof KernelError && err.code === code

const validCreds = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return normalizeCredentials({
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '628111@s.whatsapp.net' }
	})
}

test('item 305 / HB-729 add. 28: snapshotCredentials refuses an unknown top-level key', () => {
	const creds = validCreds()
	assert.throws(() => snapshotCredentials({ ...creds, mee: { id: '628111@s.whatsapp.net' } }), isCode('session/bad-credentials'))
	assert.throws(() => snapshotCredentials({ ...creds, advSecretKy: Buffer.alloc(32) }), isCode('session/bad-credentials'))
})

test('item 305 / HB-729 add. 28: snapshotCredentials refuses an unknown pair key', () => {
	const creds = validCreds()
	const withExtra = { ...creds, identityKey: { ...creds.identityKey, extra: 1 } }
	assert.throws(() => snapshotCredentials(withExtra), isCode('session/bad-credentials'))
})

test('item 305 control: a genuine snapshot still passes', () => {
	const snapped = snapshotCredentials(validCreds())
	assert.equal(snapped.me.id, '628111@s.whatsapp.net')
})

test('item 305 / HB-729 add. 28: a stored foreign key refuses the load', async () => {
	const rig = await startFakeServer({ script: () => undefined })
	const stored = { ...validCreds(), mee: { id: '628111@s.whatsapp.net' } }
	const store = {
		load: async () => stored,
		save: async () => {},
		clear: async () => {}
	}
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		credsStore: store,
		reconnect: { enabled: false }
	})
	try {
		await assert.rejects(() => client.connect(), isCode('session/bad-credentials'))
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
