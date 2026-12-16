// Fix 3.0.22 regression tests — group G6 (store/auth/migration):
// HB-795 add. 43 + HB-625 add. 22 (creds pair consistency),
// HB-974 add. 32 (migration sync-mark domains), HB-975 add. 62
// (bus emit event domain), HB-974 add. 33 (version port timeout
// domain), HB-1004 add. 196 (migration enumeration length guard),
// HB-975 add. 63 (senderMessageKeys shape), HB-975 add. 64
// (migration target residue slots), HB-1014 add. 6 (clearAll bare
// slots first), HB-755 add. 6 (single-file stamp recovery),
// HB-1004 add. 199 (pairing-code node walk bounds).
// Fully offline.

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import {
	MemoryCredsStore,
	PairingCodeManager,
	extractPairingReference,
	generateX25519KeyPair,
	normalizeCredentials,
	snapshotCredentials
} from '../dist/esm/kernel/session/index.js'
import { applyMigration, convertLegacyAuthState } from '../dist/esm/migration/index.js'
import { createVersionStore } from '../dist/esm/services/version-store.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { MemoryAuthKeyValueStore, SingleFileKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/index.js'

const hasCode = (code) => (err) => err && err.code === code
const b64 = (bytes) => Buffer.from(bytes).toString('base64')

// ---- HB-795 add. 43 / HB-625 add. 22: creds pair consistency ----

const rawCreds = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identity,
		noise,
		raw: {
			identityKey: { public: identity.publicKey, private: identity.privateKey },
			noiseKey: { public: noise.publicKey, private: noise.privateKey },
			registrationId: 7
		}
	}
}

test('HB-795 add. 43: a mismatched identity pair is refused at the normalization boundary', () => {
	const { raw } = rawCreds()
	const other = generateX25519KeyPair()
	assert.throws(
		() => normalizeCredentials({ ...raw, identityKey: { public: raw.identityKey.public, private: other.privateKey } }),
		hasCode('session/bad-credentials')
	)
	assert.throws(
		() => normalizeCredentials({ ...raw, noiseKey: { public: other.publicKey, private: raw.noiseKey.private } }),
		hasCode('session/bad-credentials')
	)
	assert.throws(
		() =>
			normalizeCredentials({
				...raw,
				pairingEphemeralKeyPair: { public: other.publicKey, private: raw.identityKey.private }
			}),
		hasCode('session/bad-credentials')
	)
})

test('HB-625 add. 22: an all-zero public key is refused, and a mismatched save never overwrites healthy creds', async () => {
	const { raw } = rawCreds()
	assert.throws(
		() => normalizeCredentials({ ...raw, identityKey: { public: Buffer.alloc(32), private: raw.identityKey.private } }),
		hasCode('session/bad-credentials')
	)

	const store = new MemoryCredsStore()
	const healthy = normalizeCredentials(raw)
	await store.save(healthy)
	const other = generateX25519KeyPair()
	await assert.rejects(
		store.save({ ...healthy, identityKey: { publicKey: healthy.identityKey.publicKey, privateKey: other.privateKey } }),
		hasCode('session/bad-credentials')
	)
	const loaded = await store.load()
	assert.deepEqual(loaded.identityKey.publicKey, healthy.identityKey.publicKey)
	assert.deepEqual(loaded.identityKey.privateKey, healthy.identityKey.privateKey)
})

test('HB-625 add. 22: snapshotCredentials refuses a mismatched pair; genuine pairs pass both boundaries', () => {
	const { identity, noise, raw } = rawCreds()
	const other = generateX25519KeyPair()
	assert.throws(
		() =>
			snapshotCredentials({
				identityKey: { publicKey: identity.publicKey, privateKey: other.privateKey },
				noiseKey: noise,
				registrationId: 7
			}),
		hasCode('session/bad-credentials')
	)
	const normalized = normalizeCredentials(raw)
	assert.deepEqual(snapshotCredentials(normalized).identityKey.publicKey, identity.publicKey)
})

// ---- HB-975 add. 62: bus emit/listenerCount event domain ----

test('HB-975 add. 62: emit and listenerCount refuse an invalid event name', () => {
	const bus = new TypedBus()
	let heard = 0
	bus.on('ping', () => {
		heard += 1
	})
	assert.throws(() => bus.emit(null, {}), hasCode('bus/invalid-argument'))
	assert.throws(() => bus.emit('', {}), hasCode('bus/invalid-argument'))
	assert.throws(() => bus.emit(42, {}), hasCode('bus/invalid-argument'))
	assert.throws(() => bus.listenerCount(null), hasCode('bus/invalid-argument'))
	assert.throws(() => bus.listenerCount(''), hasCode('bus/invalid-argument'))
	assert.equal(heard, 0)
	// Controls: a real event still emits and counts.
	bus.emit('ping', {})
	assert.equal(heard, 1)
	assert.equal(bus.listenerCount('ping'), 1)
	assert.equal(bus.listenerCount(), 1)
	// A disposed bus stays silent even for an invalid event.
	bus.dispose()
	assert.doesNotThrow(() => bus.emit(null, {}))
})

// ---- HB-974 add. 33: version-store port timeout domain ----

test('HB-974 add. 33: a fractional or over-ceiling portTimeoutMs is refused, not rounded', async () => {
	const storage = { read: async () => undefined, write: async () => {} }
	assert.throws(() => createVersionStore({ storage, portTimeoutMs: 1.5 }), hasCode('runtime/version-invalid-options'))
	assert.throws(() => createVersionStore({ storage, portTimeoutMs: 0.4 }), hasCode('runtime/version-invalid-options'))
	assert.throws(() => createVersionStore({ storage, portTimeoutMs: 2_147_483_648 }), hasCode('runtime/version-invalid-options'))
	assert.throws(() => createVersionStore({ storage, portTimeoutMs: 0 }), hasCode('runtime/version-invalid-options'))
	const store = createVersionStore({ storage, portTimeoutMs: 250 })
	assert.equal(await store.remembered(), undefined)
})

// ---- migration fixtures ----

const FIXTURE_CREDS = new URL('./fixtures/migration/legacy-auth/creds.json', import.meta.url)
const GROUP = '120363012345678901@g.us'

const donor = new EngineSignalProvider(new InMemorySignalStore())
const donorIdentity = await donor.identityKeyPair()
const donorBundle = await donor.ownPreKeyBundle({ oneTimeCount: 1 })
const donorNoise = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
const signing = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()

const withLegacyDir = async (mutateCreds, files, run) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix322-g6-'))
	try {
		const creds = JSON.parse(await fs.readFile(FIXTURE_CREDS, 'utf8'))
		creds.signedIdentityKey = { public: b64(donorIdentity.publicKey.slice(1)), private: b64(donorIdentity.privateKey) }
		creds.noiseKey = { public: b64(donorNoise.publicKey.slice(1)), private: b64(donorNoise.privateKey) }
		creds.signedPreKey = {
			keyId: donorBundle.signedPreKey.keyId,
			keyPair: { public: b64(donorBundle.signedPreKey.keyPair.publicKey.slice(1)), private: b64(donorBundle.signedPreKey.keyPair.privateKey) },
			signature: b64(donorBundle.signedPreKey.signature)
		}
		creds.signalIdentities = []
		mutateCreds(creds)
		await fs.writeFile(path.join(dir, 'creds.json'), JSON.stringify(creds))
		for (const [name, content] of Object.entries(files)) {
			await fs.writeFile(path.join(dir, name), JSON.stringify(content))
		}

		return await run(dir)
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
}

const senderKeyFile = (messageKeys) => ({
	_senderKeyStates: [
		{
			senderKeyId: 777,
			senderChainKey: { iteration: 3, seed: b64(new Uint8Array(32).fill(0xaa)) },
			senderSigningKey: { public: b64(signing.publicKey), private: b64(signing.privateKey) },
			...(messageKeys !== undefined ? { senderMessageKeys: messageKeys } : {})
		}
	]
})

// ---- HB-974 add. 32: migration sync-mark domains ----

test('HB-974 add. 32: an over-ceiling sync timestamp and a zero-width prop hash reject per mark, not per account', async () => {
	await withLegacyDir(
		(creds) => {
			creds.lastAccountSyncTimestamp = 4_102_444_801
			creds.lastPropHash = 'abc\u200bdef'
		},
		{},
		async (dir) => {
			const result = await convertLegacyAuthState(dir)
			assert.equal(result.creds.lastAccountSyncTimestamp, undefined)
			assert.equal(result.creds.lastPropHash, undefined)
			assert.equal(result.report.find((entry) => entry.component === 'creds/account-sync-timestamp')?.status, 'rejected')
			assert.equal(result.report.find((entry) => entry.component === 'creds/prop-hash')?.status, 'rejected')
			const summary = await applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore: new InMemorySignalStore() })
			assert.equal(summary.signedPreKey, true, 'the account still migrates')
		}
	)
})

test('HB-974 add. 32 control: in-domain marks still move', async () => {
	await withLegacyDir(
		(creds) => {
			// HB-974 addendum 47: a far-future mark is dropped
			// as corrupt — the in-domain control uses a
			// current mark.
			creds.lastAccountSyncTimestamp = Math.floor(Date.now() / 1000)
			creds.lastPropHash = 'abc123'
		},
		{},
		async (dir) => {
			const result = await convertLegacyAuthState(dir)
			assert.ok(Math.abs(result.creds.lastAccountSyncTimestamp - Math.floor(Date.now() / 1000)) <= 5)
			assert.equal(result.creds.lastPropHash, 'abc123')
		}
	)
})

// ---- HB-975 add. 63: senderMessageKeys shape ----

test('HB-975 add. 63: a present-but-not-array senderMessageKeys rejects the sender-key entry', async () => {
	await withLegacyDir(() => {}, { [`sender-key-${GROUP}__628222@s.whatsapp.net.json`]: senderKeyFile('junk') }, async (dir) => {
		const result = await convertLegacyAuthState(dir)
		assert.equal(result.senderKeys.length, 0)
		assert.equal(result.report.find((entry) => entry.component === `sender-key/${GROUP}`)?.status, 'rejected')
	})
})

test('HB-975 add. 63 control: an absent senderMessageKeys still moves with an empty skipped list', async () => {
	await withLegacyDir(() => {}, { [`sender-key-${GROUP}__628222@s.whatsapp.net.json`]: senderKeyFile(undefined) }, async (dir) => {
		const result = await convertLegacyAuthState(dir)
		assert.equal(result.senderKeys.length, 1)
		assert.deepEqual(result.senderKeys[0].state.skippedMessageKeys, [])
	})
})

// ---- applyMigration target probes ----

const migrationResult = () => ({
	creds: {
		identityKey: { publicKey: donorIdentity.publicKey.slice(1), privateKey: donorIdentity.privateKey },
		noiseKey: { publicKey: donorNoise.publicKey.slice(1), privateKey: donorNoise.privateKey },
		registrationId: 1234
	},
	preKeys: [
		{
			keyId: 9,
			keyPair: { publicKey: donorBundle.preKeys[0].keyPair.publicKey.slice(1), privateKey: donorBundle.preKeys[0].keyPair.privateKey }
		}
	],
	signedPreKey: {
		keyId: donorBundle.signedPreKey.keyId,
		keyPair: { publicKey: donorBundle.signedPreKey.keyPair.publicKey.slice(1), privateKey: donorBundle.signedPreKey.keyPair.privateKey },
		signature: donorBundle.signedPreKey.signature
	},
	sessions: [],
	peerIdentities: [],
	senderKeys: [
		{
			stateKey: `peer:${GROUP}:628222.1`,
			state: {
				keyId: 777,
				iteration: 3,
				chainKey: new Uint8Array(32).fill(0xaa),
				signingPublicKey: signing.publicKey,
				signingPrivateKey: signing.privateKey,
				skippedMessageKeys: []
			}
		}
	],
	appStateSyncKeys: [],
	appStateSyncVersions: [],
	lidMappings: [],
	report: []
})

test('HB-1004 add. 196: a throwing enumeration length getter refuses as migration/bad-targets, never a raw host error', async () => {
	const signalStore = new InMemorySignalStore()
	signalStore.preKeyIds = async () =>
		new Proxy([], {
			get(target, prop, receiver) {
				if (prop === 'length') {
					throw new Error('host boom')
				}

				return Reflect.get(target, prop, receiver)
			}
		})
	await assert.rejects(
		applyMigration(migrationResult(), { credsStore: new MemoryCredsStore(), signalStore }),
		hasCode('migration/bad-targets')
	)
})

test('HB-975 add. 64: a leftover pairing window refuses the migration before any write', async () => {
	const credsStore = new MemoryCredsStore()
	await credsStore.savePairingWindow({ attempts: 3, windowStartedAt: Date.now() })
	await assert.rejects(
		applyMigration(migrationResult(), { credsStore, signalStore: new InMemorySignalStore() }),
		hasCode('migration/bad-targets')
	)
	assert.equal(await credsStore.load(), undefined, 'no creds landed')
})

test('HB-975 add. 64: leftover retired sender-key ids refuse the migration', async () => {
	const signalStore = new InMemorySignalStore()
	await signalStore.saveRetiredSenderKeyIds(`peer:${GROUP}:628222.1`, [5])
	await assert.rejects(
		applyMigration(migrationResult(), { credsStore: new MemoryCredsStore(), signalStore }),
		hasCode('migration/bad-targets')
	)
	assert.equal(await signalStore.loadIdentity(), undefined, 'no identity landed')
})

test('HB-975 add. 64: leftover group holders refuse the migration; a fresh target applies', async () => {
	const signalStore = new InMemorySignalStore()
	await signalStore.saveGroupSenderKeyHolders(GROUP, { keyId: 777, holders: ['628222.1'] })
	await assert.rejects(
		applyMigration(migrationResult(), { credsStore: new MemoryCredsStore(), signalStore }),
		hasCode('migration/bad-targets')
	)

	const summary = await applyMigration(migrationResult(), { credsStore: new MemoryCredsStore(), signalStore: new InMemorySignalStore() })
	assert.equal(summary.senderKeys, 1)
})

// ---- HB-1014 add. 6: clearAll bare slots first ----

test('HB-1014 add. 6: clearAll deletes creds and identity even when foreign keys exhaust the enumeration cap first', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const auth = makeAuthStateFromStore(backend)
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	await auth.credsStore.save(
		normalizeCredentials({
			identityKey: { public: identity.publicKey, private: identity.privateKey },
			noiseKey: { public: noise.publicKey, private: noise.privateKey },
			registrationId: 7
		})
	)
	await auth.signalStore.saveIdentity({ publicKey: donorIdentity.publicKey, privateKey: donorIdentity.privateKey })

	const entries = backend.entries ?? backend['entries']
	assert.ok(entries instanceof Map, 'test reaches the memory backend map')
	// Reorder: 50.001 foreign keys enumerate before the bare slots.
	const credsText = entries.get('default:creds')
	const identityText = entries.get('default:identity')
	entries.delete('default:creds')
	entries.delete('default:identity')
	for (let index = 0; index < 50_001; index += 1) {
		entries.set(`default:foreign:${index}`, 'x')
	}

	entries.set('default:creds', credsText)
	entries.set('default:identity', identityText)

	await assert.rejects(auth.clearAll(), hasCode('auth-state/corrupt-record'))
	assert.equal(await auth.credsStore.load(), undefined, 'creds are gone despite the cap')
	assert.equal(await auth.signalStore.loadIdentity(), undefined, 'identity is gone despite the cap')
})

// ---- HB-755 add. 6: single-file stamp recovery ----

test('HB-755 add. 6: an instance blinded by a transient stat failure recovers and never clobbers a sibling', async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix322-g6-file-'))
	try {
		const file = path.join(dir, 'auth.json')
		const blind = new SingleFileKeyValueStore(file)
		await blind.set('keyA', 'old')
		// The state one transient stat failure leaves behind: a
		// populated cache whose stamp is unknown.
		blind['stampKnown'] = false
		blind['fileStamp'] = undefined

		const sibling = new SingleFileKeyValueStore(file)
		await sibling.set('keyA', 'new')
		await sibling.set('keyB', 'sibling')

		assert.equal(await blind.get('keyA'), 'new', 'the blind instance sees the sibling write after stat recovers')
		await blind.set('keyC', 'mine')
		const verify = new SingleFileKeyValueStore(file)
		assert.equal(await verify.get('keyA'), 'new')
		assert.equal(await verify.get('keyB'), 'sibling', 'the sibling key survived the blind write')
		assert.equal(await verify.get('keyC'), 'mine')
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

// ---- HB-1004 add. 199: pairing-code node walk bounds ----

test('HB-1004 add. 199: cyclic and over-deep host nodes yield no ref instead of a raw RangeError', () => {
	const cyclic = { tag: 'notification', attrs: {}, content: [] }
	cyclic.content.push(cyclic)
	assert.equal(extractPairingReference(cyclic), undefined)

	let deep = { tag: 'leaf', attrs: {}, content: [] }
	for (let index = 0; index < 200_000; index += 1) {
		deep = { tag: 'wrap', attrs: {}, content: [deep] }
	}

	assert.equal(extractPairingReference(deep), undefined)

	// The manager surface (findDescendant) answers false, not a throw.
	const manager = new PairingCodeManager({
		port: { query: async () => ({}), sendNode: () => {} },
		host: { getCreds: () => undefined, setCreds: () => {}, saveCreds: async () => {}, isRegistered: () => false }
	})
	assert.equal(manager.handleLinkCodeNotification(cyclic), false)
	assert.equal(manager.handleLinkCodeNotification(deep), false)
})

test('HB-1004 add. 199 control: a ref inside the depth cap still extracts, including through a cycle', () => {
	let node = {
		tag: 'link_code_companion_reg',
		attrs: {},
		content: [{ tag: 'ref', attrs: {}, content: Buffer.from('ref-bytes') }]
	}
	for (let index = 0; index < 100; index += 1) {
		node = { tag: 'wrap', attrs: {}, content: [node] }
	}

	assert.deepEqual(extractPairingReference(node), Buffer.from('ref-bytes'))

	const cyclicWithRef = { tag: 'notification', attrs: {}, content: [] }
	cyclicWithRef.content.push(cyclicWithRef, {
		tag: 'link_code_companion_reg',
		attrs: {},
		content: [{ tag: 'ref', attrs: {}, content: Buffer.from('ref-bytes') }]
	})
	assert.deepEqual(extractPairingReference(cyclicWithRef), Buffer.from('ref-bytes'))
})
