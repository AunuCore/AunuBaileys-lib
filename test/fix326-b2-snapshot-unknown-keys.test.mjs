// Fix 3.0.26 regression tests — HB-729 addendum 44 (item 141):
// snapshotRawCredentials rebuilt the seed from known keys only,
// dropping foreign keys before the load path's closed-key
// verdict could refuse them — a seed carrying `mee` connected
// (and re-paired) instead of failing session/bad-credentials.
// Unknown keys now ride the snapshot to normalizeCredentials,
// which refuses them. The MemoryCredsStore.save ephemeral-pair
// facet is covered too (closed by the sibling HB-975 addendum
// 72 loop). Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MemoryCredsStore } from '../dist/esm/kernel/session/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { makeClient, makeRig, registeredRaw } from './helpers/fix326-b2-rig.mjs'

const isBadCredentials = (err) => err !== null && typeof err === 'object' && err.code === 'session/bad-credentials'

test('HB-729 add. 44: a seed carrying an unknown top-level key fails the connect, not re-pairs', async () => {
	const rig = makeRig()
	const { client } = makeClient(rig, { initialCreds: { ...registeredRaw(), mee: { id: '999@s.whatsapp.net' } } })
	try {
		await assert.rejects(client.connect(), isBadCredentials)
		assert.notEqual(client.session.state(), 'registered')
	} finally {
		await client.end().catch(() => {})
	}
})

test('HB-729 add. 44: a seed pair carrying an unknown key fails the connect', async () => {
	const rig = makeRig()
	const seed = registeredRaw()
	seed.identityKey = { ...seed.identityKey, note: 'foreign' }
	const { client } = makeClient(rig, { initialCreds: seed })
	try {
		await assert.rejects(client.connect(), isBadCredentials)
	} finally {
		await client.end().catch(() => {})
	}
})

test('HB-729 add. 44: a seed ephemeral pair carrying an unknown key fails the connect', async () => {
	const rig = makeRig()
	const ephemeral = generateX25519KeyPair()
	const seed = registeredRaw({
		pairingEphemeralKeyPair: { public: ephemeral.publicKey, private: ephemeral.privateKey, note: 'foreign' }
	})
	const { client } = makeClient(rig, { initialCreds: seed })
	try {
		await assert.rejects(client.connect(), isBadCredentials)
	} finally {
		await client.end().catch(() => {})
	}
})

test('HB-729 add. 44: a clean seed still connects and registers', async () => {
	const rig = makeRig()
	const { client } = makeClient(rig, { initialCreds: registeredRaw() })
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
	} finally {
		await client.end().catch(() => {})
	}
})

test('HB-729 add. 44: MemoryCredsStore.save refuses an ephemeral pair with an unknown key', async () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	const ephemeral = generateX25519KeyPair()
	const store = new MemoryCredsStore()
	await assert.rejects(
		store.save({
			identityKey: { publicKey: identity.publicKey, privateKey: identity.privateKey },
			noiseKey: { publicKey: noise.publicKey, privateKey: noise.privateKey },
			registrationId: 4242,
			pairingEphemeralKeyPair: { publicKey: ephemeral.publicKey, privateKey: ephemeral.privateKey, note: 'foreign' }
		}),
		isBadCredentials
	)
})
