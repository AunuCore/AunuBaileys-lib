// Fix 3.0.2 regression tests: SCAN-S1 — the auth-state adapter's
// credential codec dropped every provisional pairing marker on save,
// so a restart promoted a never-registered placeholder `me` to a full
// registration (defeating the HB-611 load-side defence for every
// adapter-backed store). Fully offline.

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { generateX25519KeyPair, hasProvisionalPairingMarkers, normalizeCredentials } from '../dist/esm/kernel/session/index.js'
import { MemoryAuthKeyValueStore, makeAuthStateFromStore, useSingleFileAuthState } from '../dist/esm/store/auth-state.js'

const bytes = (fill, length = 32) => Buffer.alloc(length, fill)

// HB-795 add. 43 / HB-625 add. 22: the normalization boundary
// proves each pair, so fixture pairs are genuine key pairs,
// not fill bytes.
const pair = () => {
	const generated = generateX25519KeyPair()
	return { public: generated.publicKey, private: generated.privateKey }
}

const provisionalCreds = () =>
	normalizeCredentials({
		identityKey: pair(),
		noiseKey: pair(),
		registrationId: 1234,
		me: { id: '628123456789@s.whatsapp.net' },
		pairingCode: 'ABCD1234',
		pairingEphemeralKeyPair: pair(),
		pairingCodeRef: bytes(0x23, 16),
		pairingCodeGeneratedAt: 1700000000000
	})

/** The client registration rule (client.ts): a `me` counts as registered only with no provisional marker beside it. */
const isRegisteredRule = (creds) => creds.me !== undefined && !hasProvisionalPairingMarkers(creds)

test('SCAN-S1: provisional pairing markers survive an adapter save/load roundtrip (memory KV)', async () => {
	const store = new MemoryAuthKeyValueStore()
	const auth = makeAuthStateFromStore(store)
	const creds = provisionalCreds()
	assert.equal(isRegisteredRule(creds), false, 'fixture must start unregistered')

	await auth.credsStore.save(creds)

	const record = JSON.parse(await store.get('default:creds'))
	for (const key of ['pairingCode', 'pairingEphemeralKeyPair', 'pairingCodeRef', 'pairingCodeGeneratedAt']) {
		assert.ok(key in record, `stored record must carry ${key}`)
	}

	const loaded = await auth.credsStore.load()
	assert.deepEqual(loaded, creds, 'the whole provisional creds object must roundtrip')
	assert.equal(hasProvisionalPairingMarkers(loaded), true)
	assert.equal(isRegisteredRule(loaded), false, 'a restart must not promote provisional creds to registered')
})

test('SCAN-S1: provisional pairing markers survive the single-file backend', async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'fix302-authstate-'))
	try {
		const auth = useSingleFileAuthState(path.join(dir, 'auth.json'))
		const creds = provisionalCreds()
		await auth.credsStore.save(creds)
		const loaded = await auth.credsStore.load()
		assert.deepEqual(loaded, creds)
		assert.equal(isRegisteredRule(loaded), false)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('SCAN-S1: registered creds without markers roundtrip with no phantom markers', async () => {
	const store = new MemoryAuthKeyValueStore()
	const auth = makeAuthStateFromStore(store)
	const creds = normalizeCredentials({
		identityKey: pair(),
		noiseKey: pair(),
		registrationId: 1234,
		me: { id: '628123456789@s.whatsapp.net', name: 'Terdaftar' },
		advSecretKey: Buffer.from(Array.from({ length: 32 }, (_, i) => (0x15 + i * 7) & 0xff))
	})
	await auth.credsStore.save(creds)
	const record = JSON.parse(await store.get('default:creds'))
	for (const key of ['pairingCode', 'pairingEphemeralKeyPair', 'pairingCodeRef', 'pairingCodeGeneratedAt']) {
		assert.ok(!(key in record), `registered creds must not gain a phantom ${key}`)
	}

	const loaded = await auth.credsStore.load()
	assert.deepEqual(loaded, creds)
	assert.equal(isRegisteredRule(loaded), true)
})
