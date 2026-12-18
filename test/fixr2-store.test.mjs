// Fix batch R2 regression tests for the store/migration layer:
// HB-608 (migrated signed pre-key must be stored in the 33-byte
// prefixed form so the provider accepts it), HB-620 + HB-624 (one
// "current signed pre-key" definition — highest keyId — in both
// SignalStore implementations), HB-613 (the key/value adapter caps
// its signal collections like the in-memory store), HB-625 (save
// paths reject malformed records with the structured invalid-record
// error instead of raw TypeErrors or silent UTF-8 re-encoding),
// HB-626 (single-file backend commits its cache only after the
// persist succeeds), HB-636 migration facet (session records whose
// `_sessions` field is not the dictionary object the engine
// iterates are rejected at the migration gate),
// O-1490-A (migration seeds the one-time pre-key high-water mark so
// migrated ids can never be re-minted with different material).

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { MemoryCredsStore } from '../dist/esm/kernel/session/index.js'
import { applyMigration, convertLegacyAuthState } from '../dist/esm/migration/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { assertSerializedSessionConsistent } from '../dist/esm/signal/signal-store.js'
import { SingleFileKeyValueStore, makeAuthStateFromStore, MemoryAuthKeyValueStore } from '../dist/esm/store/index.js'

const FIXTURE_DIR = fileURLToPath(new URL('./fixtures/migration/legacy-auth/', import.meta.url))

const legacyCreds = JSON.parse(await fs.readFile(path.join(FIXTURE_DIR, 'creds.json'), 'utf8'))
const minimalCreds = async () => {
	// Genuine pairs: migration pre-validation proves consistency.
	const generator = new EngineSignalProvider(new InMemorySignalStore())
	const identity = await generator.identityKeyPair()
	const noise = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	const signed = await generator.generateSignedPreKey(1)
	const asLegacyPair = (publicKey, privateKey) => ({
		public: Buffer.from(publicKey.slice(1)).toString('base64'),
		private: Buffer.from(privateKey).toString('base64')
	})
	return JSON.stringify({
		noiseKey: asLegacyPair(noise.publicKey, noise.privateKey),
		signedIdentityKey: asLegacyPair(identity.publicKey, identity.privateKey),
		signedPreKey: {
			keyPair: asLegacyPair(signed.keyPair.publicKey, signed.keyPair.privateKey),
			keyId: signed.keyId,
			signature: Buffer.from(signed.signature).toString('base64')
		},
		registrationId: 1234,
		me: legacyCreds.me,
		registered: true
	})
}

const makeTempSource = async (files) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fixr2-store-'))
	for (const [name, content] of Object.entries(files)) {
		await fs.writeFile(path.join(dir, name), content)
	}
	return dir
}

const bytes = (length, fill) => new Uint8Array(length).fill(fill)
const prefixedPub = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 0x05
	out.fill(fill, 1)
	return out
}
// HB-625 addendum 19: save boundaries prove pair consistency,
// so the records below carry genuine signed-pre-key material
// (three donor pairs cycle by fill; the proof is memoised).
const spkDonor = new EngineSignalProvider(new InMemorySignalStore())
const spkGenuine = []
for (let i = 0; i < 3; i += 1) {
	spkGenuine.push(await spkDonor.generateSignedPreKey(i + 1))
}
const spkRecord = (keyId, fill) => {
	const genuine = spkGenuine[Math.abs(fill) % spkGenuine.length]
	return { keyId, keyPair: genuine.keyPair, signature: genuine.signature }
}
const genuinePreKey = (await spkDonor.generatePreKeys(7, 1))[0]
const sessionSa = new InMemorySignalStore()
const sessionSb = new InMemorySignalStore()
const sessionA = new EngineSignalProvider(sessionSa)
const sessionB = new EngineSignalProvider(sessionSb)
const rawBundle = await sessionB.ownPreKeyBundle({ oneTimeCount: 1 })
await sessionA.processPeerBundle('628222', {
		registrationId: await sessionB.registrationId(),
		identityKey: (await sessionB.identityKeyPair()).publicKey,
		signedPreKey: { keyId: rawBundle.signedPreKey.keyId, publicKey: rawBundle.signedPreKey.keyPair.publicKey, signature: rawBundle.signedPreKey.signature },
		oneTimePreKey: { keyId: rawBundle.preKeys[0].keyId, publicKey: rawBundle.preKeys[0].keyPair.publicKey }
	})
await sessionA.encryptForPeer('628222', new TextEncoder().encode('seed'))
const SESSION_TEXT = await sessionSa.loadSession('628222.0')
const sameBytes = (a, b) => Buffer.from(a).equals(Buffer.from(b))

const rejectsWithCode = async (promise, code) => {
	await assert.rejects(promise, (err) => {
		assert.ok(!(err instanceof TypeError), `expected a structured error, got raw TypeError: ${err.message}`)
		assert.equal(err.code, code)
		return true
	})
}

/**
 * A legacy source directory carrying REAL key material: a provider
 * generates an identity, a signed pre-key (really signed by that
 * identity) and two one-time pre-keys, and the material is written
 * back in the predecessor format (32-byte raw public keys). The
 * golden fixture's material is synthetic, so its signed pre-key
 * signature cannot verify — provider-level bundle assertions need
 * this source, while the fixture covers the store-level shape.
 */
const makeRealLegacySource = async () => {
	const generator = new EngineSignalProvider(new InMemorySignalStore())
	const identity = await generator.identityKeyPair()
	const noise = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	const registrationId = await generator.registrationId()
	const signed = await generator.generateSignedPreKey(1)
	const oneTime = await generator.generatePreKeys(1, 2)
	const rawPublic = (prefixed) => Buffer.from(prefixed.slice(1)).toString('base64')
	const asLegacyPair = (publicKey, privateKey) => ({
		public: rawPublic(publicKey),
		private: Buffer.from(privateKey).toString('base64')
	})
	const dir = await makeTempSource({
		'creds.json': JSON.stringify({
			noiseKey: asLegacyPair(noise.publicKey, noise.privateKey),
			signedIdentityKey: asLegacyPair(identity.publicKey, identity.privateKey),
			signedPreKey: {
				keyPair: asLegacyPair(signed.keyPair.publicKey, signed.keyPair.privateKey),
				keyId: signed.keyId,
				signature: Buffer.from(signed.signature).toString('base64')
			},
			registrationId,
			me: { id: '628111@s.whatsapp.net' },
			registered: true
		}),
		'pre-key-1.json': JSON.stringify({ keyPair: asLegacyPair(oneTime[0].keyPair.publicKey, oneTime[0].keyPair.privateKey) }),
		'pre-key-2.json': JSON.stringify({ keyPair: asLegacyPair(oneTime[1].keyPair.publicKey, oneTime[1].keyPair.privateKey) })
	})
	return { dir, signed, oneTime }
}

// ---- HB-608: migrated signed pre-key is stored prefixed, bundle works ------

test('HB-608: applyMigration stores the signed pre-key as 33 bytes with the 0x05 prefix', async () => {
	const result = await convertLegacyAuthState(FIXTURE_DIR)
	assert.equal(result.signedPreKey.keyPair.publicKey.length, 32, 'the converter itself still carries the raw 32-byte form')
	// HB-625 add. 12: the golden fixture's sender-key signing pair is
	// synthetic (public/private are unrelated fills), and the save
	// boundary now refuses an inconsistent state, which would refuse
	// the whole migration. The converter keeps the entry (it must not
	// drop it silently); this fixture swaps in a genuine signing pair
	// so the migration under test is a consistent one.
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

	const store = new InMemorySignalStore()
	await applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore: store })

	const stored = await store.loadSignedPreKey(result.signedPreKey.keyId)
	assert.equal(stored.keyPair.publicKey.length, 33)
	assert.equal(stored.keyPair.publicKey[0], 0x05)
	assert.ok(sameBytes(stored.keyPair.publicKey.slice(1), result.signedPreKey.keyPair.publicKey), 'the raw key bytes follow the prefix unchanged')
	assert.ok(sameBytes(stored.keyPair.privateKey, result.signedPreKey.keyPair.privateKey))
	assert.ok(sameBytes(stored.signature, result.signedPreKey.signature))
})

test('HB-608: a real EngineSignalProvider over a migrated store publishes a bundle instead of throwing signal/corrupt-signed-pre-key', async () => {
	const { dir, signed } = await makeRealLegacySource()
	try {
		const result = await convertLegacyAuthState(dir)
		const store = new InMemorySignalStore()
		await applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore: store })

		const stored = await store.loadSignedPreKey(signed.keyId)
		assert.equal(stored.keyPair.publicKey.length, 33)
		assert.equal(stored.keyPair.publicKey[0], 0x05)

		const provider = new EngineSignalProvider(store)
		const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
		assert.equal(bundle.signedPreKey.keyId, signed.keyId)
		assert.ok(sameBytes(bundle.signedPreKey.keyPair.publicKey, stored.keyPair.publicKey))
		assert.equal(bundle.preKeys.length, 1)
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

// ---- HB-620 + HB-624: one "current" definition in both stores --------------

for (const [label, makeStore] of [
	['InMemorySignalStore', () => new InMemorySignalStore()],
	['auth-state adapter', () => makeAuthStateFromStore(new MemoryAuthKeyValueStore()).signalStore]
]) {
	test(`HB-620/HB-624 (${label}): re-saving an old signed pre-key id does not change "current" — highest keyId wins`, async () => {
		const store = makeStore()
		const a = spkRecord(1, 0xaa)
		const b = spkRecord(2, 0xbb)
		const c = spkRecord(1, 0xcc)
		await store.saveSignedPreKey(a)
		await store.saveSignedPreKey(b)
		await store.saveSignedPreKey(c)

		const current = await store.loadSignedPreKey()
		assert.equal(current.keyId, 2)
		assert.ok(sameBytes(current.keyPair.publicKey, b.keyPair.publicKey), "current carries B's material, not the re-saved C")
		assert.ok(sameBytes(current.signature, b.signature))

		// The re-saved old id is still stored under its own id.
		const old = await store.loadSignedPreKey(1)
		assert.ok(sameBytes(old.keyPair.publicKey, c.keyPair.publicKey))
	})
}

// ---- HB-613: adapter collection caps ----------------------------------------

test('HB-613: adapter caps signed pre-keys at 1000, evicting the smallest ids first', async () => {
	const kv = new MemoryAuthKeyValueStore()
	const auth = makeAuthStateFromStore(kv)
	for (let id = 1; id <= 1001; id += 1) {
		await auth.signalStore.saveSignedPreKey(spkRecord(id, id % 256))
	}

	const keys = await kv.list('default:signed-pre-key:')
	assert.equal(keys.length, 1000)
	assert.equal(await auth.signalStore.loadSignedPreKey(1), undefined, 'id 1 was evicted')
	const newest = await auth.signalStore.loadSignedPreKey()
	assert.equal(newest.keyId, 1001)
	assert.ok((await auth.signalStore.loadSignedPreKey(1001)) !== undefined)
})

test('HB-613: adapter caps sessions at 2000, evicting the lexicographically first address', async () => {
	const kv = new MemoryAuthKeyValueStore()
	const auth = makeAuthStateFromStore(kv)
	// Zero-padded so lexicographic order (the adapter's eviction
	// order for address-keyed collections) matches numeric order.
	const address = (i) => `${100000 + i}.1`
	for (let i = 1; i <= 2001; i += 1) {
		await auth.signalStore.saveSession(address(i), SESSION_TEXT)
	}

	const keys = await kv.list('default:session:')
	assert.equal(keys.length, 2000)
	assert.equal(await auth.signalStore.loadSession(address(1)), undefined, 'the first session was evicted')
	assert.equal(await auth.signalStore.loadSession(address(2001)), SESSION_TEXT)
})

test('HB-613: adapter caps sender-key states at 1000, evicting the first state key', async () => {
	const kv = new MemoryAuthKeyValueStore()
	const auth = makeAuthStateFromStore(kv)
	const state = (i) => ({ keyId: i, iteration: 0, chainKey: bytes(32, 7), signingPublicKey: prefixedPub(9), skippedMessageKeys: [] })
	const stateKey = (i) => `group${String(i).padStart(4, '0')}@g.us`
	for (let i = 1; i <= 1001; i += 1) {
		await auth.signalStore.saveSenderKeyState(stateKey(i), state(i))
	}

	const keys = await kv.list('default:sender-key:')
	assert.equal(keys.length, 1000)
	assert.equal(await auth.signalStore.loadSenderKeyState(stateKey(1)), undefined, 'the first sender-key state was evicted')
	assert.ok((await auth.signalStore.loadSenderKeyState(stateKey(1001))) !== undefined)
})

// ---- HB-625: malformed save records reject with the structured error --------

const b64Of = (arr) => Buffer.from(arr).toString('base64')

/**
 * A consistent sender-key state for the HB-625 control roundtrip:
 * since HB-625 add. 12 the save boundary refuses a state whose
 * signing private key is not the pair of the public key, whose
 * distribution snapshot is garbage, or whose skipped keys sit
 * at/ahead of the chain — all three held for the old fill-byte
 * fixture. A genuine provider state (advanced two steps so a
 * behind-the-chain skipped key is consistent) is the valid record.
 */
const genuineSenderState = async () => {
	const donorStore = new InMemorySignalStore()
	const donor = new EngineSignalProvider(donorStore)
	await donor.createGroupSession('120363001@g.us')
	await donor.encryptForGroup('120363001@g.us', new TextEncoder().encode('m1'))
	await donor.encryptForGroup('120363001@g.us', new TextEncoder().encode('m2'))
	const state = await donorStore.loadSenderKeyState('own:120363001@g.us')
	return { ...state, skippedMessageKeys: [{ iteration: 1, messageKey: bytes(32, 8) }] }
}
const validSenderState = () => ({
	keyId: 1,
	iteration: 0,
	chainKey: bytes(32, 5),
	signingPublicKey: prefixedPub(6),
	signingPrivateKey: bytes(32, 7),
	skippedMessageKeys: [{ iteration: 3, messageKey: bytes(32, 8) }],
	distributionMessage: bytes(40, 9)
})

for (const [label, makeStore, code] of [
	['auth-state adapter', () => makeAuthStateFromStore(new MemoryAuthKeyValueStore()).signalStore, 'auth-state/invalid-record'],
	['InMemorySignalStore', () => new InMemorySignalStore(), 'signal/invalid-record']
]) {
	test(`HB-625 (${label}): malformed save records reject with ${code}, never a raw TypeError or silent re-encoding`, async () => {
		const store = makeStore()

		// P1: pre-key record without a keyPair.
		await rejectsWithCode(store.savePreKey({ keyId: 1 }), code)
		// P2: signed pre-key without a signature.
		await rejectsWithCode(
			store.saveSignedPreKey({ keyId: 1, keyPair: { publicKey: prefixedPub(1), privateKey: bytes(32, 1) } }),
			code
		)
		// P3: sender-key state without skippedMessageKeys.
		const noSkipped = validSenderState()
		delete noSkipped.skippedMessageKeys
		await rejectsWithCode(store.saveSenderKeyState('120363001@g.us', noSkipped), code)
		// P4: sender-key chainKey as a base64 STRING — rejected, not UTF-8 re-encoded.
		const stringChain = { ...validSenderState(), chainKey: b64Of(bytes(32, 5)) }
		await rejectsWithCode(store.saveSenderKeyState('120363001@g.us', stringChain), code)
		// P5: pre-key publicKey as a base64 string, and as a plain array.
		await rejectsWithCode(
			store.savePreKey({ keyId: 2, keyPair: { publicKey: b64Of(prefixedPub(2)), privateKey: bytes(32, 2) } }),
			code
		)
		await rejectsWithCode(store.savePreKey({ keyId: 2, keyPair: { publicKey: [...prefixedPub(2)], privateKey: bytes(32, 2) } }), code)

		// Nothing malformed was persisted under any of those attempts.
		assert.equal(await store.loadPreKey(1), undefined)
		assert.equal(await store.loadPreKey(2), undefined)
		assert.equal(await store.loadSenderKeyState('120363001@g.us'), undefined)
	})

	test(`HB-625 (${label}) control: valid records roundtrip byte-identical`, async () => {
		const store = makeStore()
		const preKey = genuinePreKey
		await store.savePreKey(preKey)
		const loadedPreKey = await store.loadPreKey(7)
		assert.ok(sameBytes(loadedPreKey.keyPair.publicKey, preKey.keyPair.publicKey))
		assert.ok(sameBytes(loadedPreKey.keyPair.privateKey, preKey.keyPair.privateKey))

		const state = await genuineSenderState()
		await store.saveSenderKeyState('120363001@g.us', state)
		const loaded = await store.loadSenderKeyState('120363001@g.us')
		assert.ok(sameBytes(loaded.chainKey, state.chainKey))
		assert.ok(sameBytes(loaded.signingPublicKey, state.signingPublicKey))
		assert.ok(sameBytes(loaded.signingPrivateKey, state.signingPrivateKey))
		assert.ok(sameBytes(loaded.distributionMessage, state.distributionMessage))
		assert.equal(loaded.skippedMessageKeys.length, 1)
		assert.ok(sameBytes(loaded.skippedMessageKeys[0].messageKey, state.skippedMessageKeys[0].messageKey))
	})
}

// ---- HB-626: single-file backend commits only after a successful persist ----

const breakParentDir = async (base, dir) => {
	await fs.rename(dir, path.join(base, 'moved'))
	await fs.writeFile(dir, 'blocker')
}

test('HB-626: a failed persist on set leaves the cache and the disk at the old state', async () => {
	const base = await fs.mkdtemp(path.join(os.tmpdir(), 'fixr2-hb626-'))
	const dir = path.join(base, 'authdir')
	await fs.mkdir(dir)
	const file = path.join(dir, 'auth.json')
	const store = new SingleFileKeyValueStore(file)
	try {
		await store.set('a', '1')
		await breakParentDir(base, dir)

		await assert.rejects(store.set('b', '2'))
		assert.equal(await store.get('b'), undefined, 'the un-persisted value is not visible')
		assert.equal(await store.get('a'), '1')
		const onDisk = JSON.parse(await fs.readFile(path.join(base, 'moved', 'auth.json'), 'utf8'))
		assert.deepEqual(onDisk.entries, { a: '1' })
	} finally {
		store.dispose()
		await fs.rm(base, { recursive: true, force: true })
	}
})

test('HB-626: a failed persist on delete keeps the entry in cache and on disk', async () => {
	const base = await fs.mkdtemp(path.join(os.tmpdir(), 'fixr2-hb626-'))
	const dir = path.join(base, 'authdir')
	await fs.mkdir(dir)
	const file = path.join(dir, 'auth.json')
	const store = new SingleFileKeyValueStore(file)
	try {
		await store.set('a', '1')
		await breakParentDir(base, dir)

		await assert.rejects(store.delete('a'))
		assert.equal(await store.get('a'), '1', 'the entry whose delete never persisted is still there')
		const onDisk = JSON.parse(await fs.readFile(path.join(base, 'moved', 'auth.json'), 'utf8'))
		assert.deepEqual(onDisk.entries, { a: '1' })
	} finally {
		store.dispose()
		await fs.rm(base, { recursive: true, force: true })
	}
})

// ---- HB-636 (migration facet): the session gate rejects bad shapes ----------

test('HB-636: a session record with a non-object _sessions field is rejected at migration and never reaches the store', async () => {
	const dir = await makeTempSource({
		'creds.json': await minimalCreds(),
		'session-628333@s_whatsapp_net.json': JSON.stringify({ _sessions: 'nope', record: {} }),
		'session-628444@s_whatsapp_net.json': JSON.stringify([1, 2, 3]),
		'session-628555@s_whatsapp_net.json': SESSION_TEXT
	})
	try {
		const result = await convertLegacyAuthState(dir)

		const badEntry = result.report.find((entry) => entry.component === 'session/628333.0')
		assert.ok(badEntry, 'a report entry exists for the malformed session')
		assert.equal(badEntry.status, 'rejected')
		const arrayEntry = result.report.find((entry) => entry.component === 'session/628444.0')
		assert.equal(arrayEntry.status, 'rejected', 'a non-object session record is rejected too')

		assert.equal(result.sessions.length, 1, 'only the well-formed record migrates')
		assert.equal(result.sessions[0].address, '628555.0')
		assert.equal(result.sessions[0].serialized, SESSION_TEXT, 'the well-formed record crosses verbatim')

		const store = new InMemorySignalStore()
		await applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore: store })
		assert.equal(await store.loadSession('628333.0'), undefined)
		assert.equal(await store.loadSession('628444.0'), undefined)
		assert.equal(await store.loadSession('628555.0'), result.sessions[0].serialized)
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

// ---- O-1490-A: migration seeds the one-time pre-key high-water mark ---------

test('O-1490-A: applyMigration seeds the high-water mark, so consumed migrated ids are never re-minted', async () => {
	const { dir } = await makeRealLegacySource()
	try {
		const result = await convertLegacyAuthState(dir)
		assert.deepEqual(
			result.preKeys.map((record) => record.keyId),
			[1, 2],
			'the source carries one-time pre-keys 1 and 2'
		)

		const store = new InMemorySignalStore()
		await applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore: store })
		assert.equal(await store.loadPreKeyHighWater(), 2, 'the mark is seeded to the highest migrated pre-key id')

		// The migrated keys themselves keep their material, and a bundle
		// over the migrated store continues strictly after them.
		const migrated = await store.loadPreKey(1)
		// applyMigration stores one-time pre-keys in the 33-byte
		// prefixed form (like the signed pre-key, HB-608), because
		// the store's exact-length save guard rejects the raw
		// 32-byte form the converter carries; the raw material
		// follows the prefix unchanged.
		assert.equal(migrated.keyPair.publicKey.length, 33)
		assert.equal(migrated.keyPair.publicKey[0], 0x05)
		assert.ok(sameBytes(migrated.keyPair.publicKey.slice(1), result.preKeys[0].keyPair.publicKey))
		const provider = new EngineSignalProvider(store)
		const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 2 })
		assert.deepEqual(
			bundle.preKeys.map((record) => record.keyId),
			[3, 4],
			'replenishment mints fresh ids after the migrated ones'
		)

		// Simulate every migrated key being consumed (the engine deletes
		// a one-time key on use) plus a provider restart: a fresh
		// provider must still not re-mint any previously issued id,
		// because the seeded/persisted mark survives the empty id set.
		await store.removePreKey(1)
		await store.removePreKey(2)
		const freshProvider = new EngineSignalProvider(store)
		const next = await freshProvider.ownPreKeyBundle({ oneTimeCount: 1 })
		assert.ok(next.preKeys[0].keyId > 4, `no re-mint of an issued id (got ${next.preKeys[0].keyId})`)
		const reminted = await store.loadPreKey(1)
		assert.equal(reminted, undefined, 'id 1 was not silently re-created with different material')
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})
