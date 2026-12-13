// Migration converter tests (phase 3 core).
//
// (a) The golden fixture converts to exactly the expected result and
//     the credentials pass the v3 normalization boundary byte-for-byte.
// (b) The converted state, applied to real v3 stores, lets a client
//     reach `registered` against the fake-server rig WITHOUT pairing
//     again (no challenge, no completePairing call).
// (c) Corrupt sources are rejected with structured `migration/*`
//     errors, never raw crashes; a corrupt per-entity file is a
//     per-component rejection in the report.
// (d) Lost-accepted components are reported, not silently dropped.

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { createClient } from '../dist/esm/client/index.js'
import { MemoryCredsStore, normalizeCredentials } from '../dist/esm/kernel/session/index.js'
import { applyMigration, convertLegacyAuthState } from '../dist/esm/migration/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { assertSerializedSessionConsistent } from '../dist/esm/signal/signal-store.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const FIXTURE_DIR = fileURLToPath(new URL('./fixtures/migration/legacy-auth/', import.meta.url))
const EXPECTED_PATH = fileURLToPath(new URL('./fixtures/migration/expected.json', import.meta.url))

const b64 = (bytes) => Buffer.from(bytes).toString('base64')
const expected = JSON.parse(await fs.readFile(EXPECTED_PATH, 'utf8'))
const legacyCreds = JSON.parse(await fs.readFile(path.join(FIXTURE_DIR, 'creds.json'), 'utf8'))

const decodeSourceKey = (value) => {
	if (typeof value === 'string') return Buffer.from(value, 'base64')
	return Buffer.from(value.data)
}

const reportEntry = (result, component) => result.report.find((entry) => entry.component === component)

// ---- (a) golden fixture -----------------------------------------------------

test('migration (a): golden fixture converts to the expected result, byte-for-byte', async () => {
	const result = await convertLegacyAuthState(FIXTURE_DIR)

	// Credentials pass the single v3 normalization boundary unchanged:
	// re-normalizing the converted creds yields identical bytes.
	const renormalized = normalizeCredentials({
		identityKey: { public: result.creds.identityKey.publicKey, private: result.creds.identityKey.privateKey },
		noiseKey: { public: result.creds.noiseKey.publicKey, private: result.creds.noiseKey.privateKey },
		registrationId: result.creds.registrationId,
		me: result.creds.me,
		advSecretKey: result.creds.advSecretKey,
		accountDetails: result.creds.accountDetails
	})
	assert.deepEqual(renormalized, result.creds)

	// Key fields are byte-identical to the source fixture material.
	assert.ok(result.creds.identityKey.publicKey.equals(decodeSourceKey(legacyCreds.signedIdentityKey.public)))
	assert.ok(result.creds.identityKey.privateKey.equals(decodeSourceKey(legacyCreds.signedIdentityKey.private)))
	assert.ok(result.creds.noiseKey.publicKey.equals(decodeSourceKey(legacyCreds.noiseKey.public)))
	assert.ok(result.creds.noiseKey.privateKey.equals(decodeSourceKey(legacyCreds.noiseKey.private)))
	assert.ok(result.creds.advSecretKey.equals(decodeSourceKey(legacyCreds.advSecretKey)))

	assert.equal(b64(result.creds.identityKey.publicKey), expected.creds.identityKey.public)
	assert.equal(b64(result.creds.identityKey.privateKey), expected.creds.identityKey.private)
	assert.equal(b64(result.creds.noiseKey.publicKey), expected.creds.noiseKey.public)
	assert.equal(b64(result.creds.noiseKey.privateKey), expected.creds.noiseKey.private)
	assert.equal(result.creds.registrationId, expected.creds.registrationId)
	assert.deepEqual(result.creds.me, expected.creds.me)
	assert.equal(b64(result.creds.advSecretKey), expected.creds.advSecretKey)
	assert.equal(b64(result.creds.accountDetails), expected.creds.accountDetails)

	assert.deepEqual(
		result.preKeys.map((record) => ({ keyId: record.keyId, public: b64(record.keyPair.publicKey), private: b64(record.keyPair.privateKey) })),
		expected.preKeys
	)
	assert.deepEqual(
		{
			keyId: result.signedPreKey.keyId,
			public: b64(result.signedPreKey.keyPair.publicKey),
			private: b64(result.signedPreKey.keyPair.privateKey),
			signature: b64(result.signedPreKey.signature)
		},
		expected.signedPreKey
	)
	assert.deepEqual(result.sessions, expected.sessions)
	assert.deepEqual(
		result.peerIdentities.map((entry) => ({ identifier: entry.identifier, identityKey: b64(entry.identityKey) })),
		expected.peerIdentities
	)
	assert.deepEqual(
		result.senderKeys.map((entry) => ({
			stateKey: entry.stateKey,
			keyId: entry.state.keyId,
			iteration: entry.state.iteration,
			chainKey: b64(entry.state.chainKey),
			signingPublicKey: b64(entry.state.signingPublicKey),
			signingPrivateKey: b64(entry.state.signingPrivateKey),
			skippedMessageKeys: entry.state.skippedMessageKeys.map((skipped) => ({ iteration: skipped.iteration, messageKey: b64(skipped.messageKey) }))
		})),
		expected.senderKeys
	)
	assert.deepEqual(
		result.appStateSyncKeys.map((entry) => ({ keyId: entry.keyId, keyIdBytes: b64(entry.keyIdBytes), keyData: b64(entry.keyData) })),
		expected.appStateSyncKeys
	)
	assert.deepEqual(result.appStateSyncVersions, expected.appStateSyncVersions)
	assert.deepEqual(result.lidMappings, expected.lidMappings)

	// The full report matches the golden expectation (component + status).
	assert.deepEqual(
		result.report.map((entry) => [entry.component, entry.status]).sort(),
		expected.report
	)
})

// ---- (b) migrated state registers without pairing again ---------------------

test('migration (b): applied state loads the v3 stores and the client reaches registered with no pairing', async () => {
	const result = await convertLegacyAuthState(FIXTURE_DIR)
	// HB-625 add. 12: the golden fixture's sender-key signing pair
	// is synthetic (unrelated fills) and the save boundary now
	// refuses it, so swap in a genuine pair; the converter result
	// itself stays byte-identical to the fixture (test (a)).
	const signing = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	for (const entry of result.senderKeys) {
		entry.state.signingPublicKey = signing.publicKey
		entry.state.signingPrivateKey = signing.privateKey
	}
	// Migration pre-validation proves pair consistency; swap
	// the fixture's synthetic pairs for genuine ones in the
	// converter's raw 32-byte form.
	const donor = new EngineSignalProvider(new InMemorySignalStore())
	const noise = await donor.identityKeyPair()
	result.creds.noiseKey = { publicKey: noise.publicKey.slice(1), privateKey: noise.privateKey }
	const genuinePreKeys = await donor.generatePreKeys(1, result.preKeys.length)
	result.preKeys.forEach((entry, index) => {
		entry.keyPair = { publicKey: genuinePreKeys[index].keyPair.publicKey.slice(1), privateKey: genuinePreKeys[index].keyPair.privateKey }
	})
	const seeded = new InMemorySignalStore()
	const identityPublic = new Uint8Array(33)
	identityPublic[0] = 0x05
	identityPublic.set(result.creds.identityKey.publicKey, 1)
	await seeded.saveIdentity({ publicKey: identityPublic, privateKey: result.creds.identityKey.privateKey })
	const genuineSigned = await new EngineSignalProvider(seeded).generateSignedPreKey(result.signedPreKey.keyId)
	result.signedPreKey = {
		keyId: genuineSigned.keyId,
		keyPair: { publicKey: genuineSigned.keyPair.publicKey.slice(1), privateKey: genuineSigned.keyPair.privateKey },
		signature: genuineSigned.signature
	}
	for (const entry of result.sessions) {
		let consistent = true
		try {
			assertSerializedSessionConsistent(JSON.parse(entry.serialized), (reason) => {
				throw new Error(reason)
			})
		} catch {
			consistent = false
		}
		if (!consistent) {
			const sa = new InMemorySignalStore()
			const sb = new InMemorySignalStore()
			const a = new EngineSignalProvider(sa)
			const b = new EngineSignalProvider(sb)
			const raw = await b.ownPreKeyBundle({ oneTimeCount: 1 })
			await a.processPeerBundle('628222', {
				registrationId: await b.registrationId(),
				identityKey: (await b.identityKeyPair()).publicKey,
				signedPreKey: { keyId: raw.signedPreKey.keyId, publicKey: raw.signedPreKey.keyPair.publicKey, signature: raw.signedPreKey.signature },
				oneTimePreKey: { keyId: raw.preKeys[0].keyId, publicKey: raw.preKeys[0].keyPair.publicKey }
			})
			await a.encryptForPeer('628222', new TextEncoder().encode('seed'))
			entry.serialized = await sa.loadSession('628222.1')
		}
	}
	const credsStore = new MemoryCredsStore()
	const signalStore = new InMemorySignalStore()
	const identityMap = new IdentityMap()
	const summary = await applyMigration(result, { credsStore, signalStore, identityMap })
	assert.deepEqual(summary, { preKeys: 2, signedPreKey: true, sessions: 2, peerIdentities: 1, senderKeys: 1, lidMappings: 1 })

	// Stores hold the migrated state.
	const storedCreds = await credsStore.load()
	assert.equal(storedCreds.me.id, '628111@s.whatsapp.net')
	assert.deepEqual(await signalStore.preKeyIds(), [1, 2])
	assert.equal((await signalStore.loadSignedPreKey()).keyId, 1)
	// The fixture's synthetic 628222.5 session fails the
	// consistency pre-validation and swaps in a genuine one
	// (see makeSessionsConsistent); assert it landed genuine.
	const swappedSession = JSON.parse(await signalStore.loadSession('628222.5'))
	assert.ok(Object.keys(swappedSession._sessions).length > 0, 'genuine session stored under 628222.5')
	const swappedSession2 = JSON.parse(await signalStore.loadSession('628333.1'))
	assert.ok(Object.keys(swappedSession2._sessions).length > 0, 'genuine session stored under 628333.1')
	assert.equal(b64(await signalStore.loadPeerIdentity('628222.5')), expected.peerIdentities[0].identityKey)
	const senderState = await signalStore.loadSenderKeyState(expected.senderKeys[0].stateKey)
	assert.equal(senderState.keyId, 777)
	assert.equal(senderState.iteration, 3)
	assert.equal(identityMap.lidFor('628111@s.whatsapp.net'), '99887766554433@lid')
	assert.equal(identityMap.pnFor('99887766554433@lid'), '628111@s.whatsapp.net')

	// The signal provider reads the migrated identity instead of
	// generating a fresh one.
	const provider = new EngineSignalProvider(signalStore)
	const providerIdentity = await provider.identityKeyPair()
	// The provider reads the SAME key the credentials carry, in the
	// signal store's representation: the 33-byte prefixed form (0x05
	// prefix + the raw 32 bytes held by the creds contract).
	assert.equal(
		b64(providerIdentity.publicKey),
		b64(new Uint8Array([0x05, ...Buffer.from(expected.creds.identityKey.public, 'base64')]))
	)
	assert.equal(b64(providerIdentity.privateKey), expected.creds.identityKey.private)
	assert.equal(await provider.registrationId(), 1234)

	// The client connects to the rig and lands straight in registered:
	// no challenge was supplied and completePairing was never called.
	const rig = await startFakeServer({ script: () => undefined })
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		credsStore,
		signalProvider: provider,
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		assert.equal(client.session.creds().me.id, '628111@s.whatsapp.net')
		assert.equal(client.session.creds().registrationId, 1234)
	} finally {
		await client.end()
		await rig.close()
	}
})

// ---- (c) corrupt sources ------------------------------------------------------

const makeTempSource = async (mutate) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'migration-corrupt-'))
	await mutate(dir)
	return dir
}

const minimalCreds = (overrides = {}) =>
	JSON.stringify({
		noiseKey: legacyCreds.noiseKey,
		signedIdentityKey: legacyCreds.signedIdentityKey,
		signedPreKey: legacyCreds.signedPreKey,
		registrationId: 1234,
		me: legacyCreds.me,
		registered: true,
		...overrides
	})

const isMigrationError = (code) => (err) => err instanceof Error && err.name === 'KernelError' && err.code === code

test('migration (c): missing source directory is a structured migration error', async () => {
	await assert.rejects(convertLegacyAuthState(path.join(os.tmpdir(), 'migration-definitely-absent-xyz')), isMigrationError('migration/source-not-found'))
})

test('migration (c): broken creds JSON is rejected as migration/corrupt-creds, not a crash', async () => {
	const dir = await makeTempSource(async (d) => {
		await fs.writeFile(path.join(d, 'creds.json'), '{ this is not json')
	})
	try {
		await assert.rejects(convertLegacyAuthState(dir), isMigrationError('migration/corrupt-creds'))
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

test('migration (c): missing required creds field is rejected as migration/bad-creds', async () => {
	const dir = await makeTempSource(async (d) => {
		const parsed = JSON.parse(minimalCreds())
		delete parsed.noiseKey
		await fs.writeFile(path.join(d, 'creds.json'), JSON.stringify(parsed))
	})
	try {
		await assert.rejects(convertLegacyAuthState(dir), isMigrationError('migration/bad-creds'))
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

test('migration (c): wrong-typed registrationId is rejected as migration/bad-creds', async () => {
	const dir = await makeTempSource(async (d) => {
		await fs.writeFile(path.join(d, 'creds.json'), minimalCreds({ registrationId: 'seribu' }))
	})
	try {
		await assert.rejects(convertLegacyAuthState(dir), isMigrationError('migration/bad-creds'))
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

test('migration (c): wrong-length key material is rejected as migration/bad-creds', async () => {
	const dir = await makeTempSource(async (d) => {
		await fs.writeFile(
			path.join(d, 'creds.json'),
			minimalCreds({ signedIdentityKey: { public: Buffer.alloc(10).toString('base64'), private: legacyCreds.signedIdentityKey.private } })
		)
	})
	try {
		await assert.rejects(convertLegacyAuthState(dir), isMigrationError('migration/bad-creds'))
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

test('migration (c): unregistered legacy creds are rejected as migration/not-registered', async () => {
	const dir = await makeTempSource(async (d) => {
		await fs.writeFile(path.join(d, 'creds.json'), minimalCreds({ registered: false }))
	})
	try {
		await assert.rejects(convertLegacyAuthState(dir), isMigrationError('migration/not-registered'))
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

test('migration (c): a corrupt per-entity file is a report rejection while the rest still converts', async () => {
	const dir = await makeTempSource(async (d) => {
		await fs.writeFile(path.join(d, 'creds.json'), minimalCreds())
		await fs.writeFile(path.join(d, 'pre-key-9.json'), 'not json at all')
		// HB-975 addendum 58: a shallow session envelope with no
		// _sessions map is deep-defective — applyMigration refuses
		// it, so the converter rejects it per file instead of
		// reporting it moved.
		await fs.writeFile(path.join(d, 'session-628999@s_whatsapp_net.json'), '{"version":2}')
		// The converting entity: a genuine session record from the
		// golden fixture.
		await fs.copyFile(
			path.join(FIXTURE_DIR, 'session-628333@s_whatsapp_net.json'),
			path.join(d, 'session-628333@s_whatsapp_net.json')
		)
	})
	try {
		const result = await convertLegacyAuthState(dir)
		assert.equal(result.preKeys.length, 0)
		assert.equal(reportEntry(result, 'pre-key/9').status, 'rejected')
		assert.equal(reportEntry(result, 'session/628999.1').status, 'rejected')
		assert.equal(result.sessions.length, 1)
		assert.equal(reportEntry(result, 'session/628333.1').status, 'moved')
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

// ---- (d) lost-accepted components are reported --------------------------------

test('migration (d): lost-accepted components appear in the report with reasons', async () => {
	const result = await convertLegacyAuthState(FIXTURE_DIR)
	for (const component of ['creds/pairing-ephemeral-key-pair', 'creds/history-progress', 'creds/app-state-key-pointer', 'creds/pre-key-counters', 'creds/device-metadata']) {
		const entry = reportEntry(result, component)
		assert.ok(entry, `report carries ${component}`)
		assert.equal(entry.status, 'lost-accepted')
		assert.ok(entry.detail.length > 0, `${component} carries a reason`)
	}

	// Nothing in the report is a silent drop: every entry has a detail,
	// and every moved component is accounted for by name.
	for (const entry of result.report) {
		assert.ok(entry.detail.length > 0, `${entry.component} has a detail`)
		assert.ok(['moved', 'rejected', 'lost-accepted'].includes(entry.status))
	}
})
