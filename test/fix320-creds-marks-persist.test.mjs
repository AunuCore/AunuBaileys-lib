// fix320-creds-marks-persist.test.mjs — HB-1035 addendum 7 regression.
//
// The add. 6 session-sync marks (lastPropHash,
// lastAccountSyncTimestamp) survived normalize/snapshot but were
// dropped by every store's save-side raw view and by the adapter
// decode, so a restart always saw a first-seen dirty mark and the
// account_sync clean never fired. Marks must round-trip through
// MemoryCredsStore, the adapter auth state, and SingleFile.

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { MemoryCredsStore, generateX25519KeyPair, normalizeCredentials } from '../dist/esm/kernel/session/index.js'
import { MemoryAuthKeyValueStore, makeAuthStateFromStore, useSingleFileAuthState } from '../dist/esm/store/auth-state.js'

const credsWithMarks = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return normalizeCredentials({
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net', name: 'Rig User' },
		lastAccountSyncTimestamp: 1797084942,
		lastPropHash: 'prop-hash-abc'
	})
}

test('HB-1035 add. 7: MemoryCredsStore round-trips the session-sync marks', async () => {
	const store = new MemoryCredsStore()
	await store.save(credsWithMarks())
	const loaded = await store.load()
	assert.equal(loaded.lastAccountSyncTimestamp, 1797084942)
	assert.equal(loaded.lastPropHash, 'prop-hash-abc')
})

test('HB-1035 add. 7: adapter auth state round-trips the marks across instances', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const first = makeAuthStateFromStore(backend)
	await first.credsStore.save(credsWithMarks())
	const second = makeAuthStateFromStore(backend)
	const loaded = await second.credsStore.load()
	assert.equal(loaded.lastAccountSyncTimestamp, 1797084942)
	assert.equal(loaded.lastPropHash, 'prop-hash-abc')
})

test('HB-1035 add. 7: SingleFile auth state round-trips the marks across instances', async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'fix320-marks-'))
	try {
		const file = path.join(dir, 'auth.json')
		const first = useSingleFileAuthState(file)
		await first.credsStore.save(credsWithMarks())
		const second = useSingleFileAuthState(file)
		const loaded = await second.credsStore.load()
		assert.equal(loaded.lastAccountSyncTimestamp, 1797084942)
		assert.equal(loaded.lastPropHash, 'prop-hash-abc')
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('HB-1035 add. 7: absent marks stay absent (no fabricated defaults)', async () => {
	const store = new MemoryCredsStore()
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	await store.save(
		normalizeCredentials({
			identityKey: { public: identity.publicKey, private: identity.privateKey },
			noiseKey: { public: noise.publicKey, private: noise.privateKey },
			registrationId: 4242,
			me: { id: '6212345@s.whatsapp.net' }
		})
	)
	const loaded = await store.load()
	assert.equal(loaded.lastAccountSyncTimestamp, undefined)
	assert.equal(loaded.lastPropHash, undefined)
})
