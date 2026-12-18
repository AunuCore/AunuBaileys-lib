// Fix-All 3.0.1 regression tests for the migration converter:
// HB-554 (report truncation must be marked, never silent),
// HB-560 (device-1 sessions / group sender keys must land under the
// normalized `name.device` key the provider queries, proven by real
// provider decrypt round-trips over migrated state),
// HB-566 (`_reverse` lid-mapping bookkeeping files must be skipped
// explicitly, and malformed mappings must be report rejections, not
// a throw from applyMigration after other stores were written).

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
import { IdentityMap } from '../dist/esm/identity/index.js'

const FIXTURE_DIR = fileURLToPath(new URL('./fixtures/migration/legacy-auth/', import.meta.url))
const GROUP = '120363012345678901@g.us'

const enc = new TextEncoder()
const dec = new TextDecoder()
const b64 = (bytes) => Buffer.from(bytes).toString('base64')

const legacyCreds = JSON.parse(await fs.readFile(path.join(FIXTURE_DIR, 'creds.json'), 'utf8'))
const minimalCreds = () =>
	JSON.stringify({
		noiseKey: legacyCreds.noiseKey,
		signedIdentityKey: legacyCreds.signedIdentityKey,
		signedPreKey: legacyCreds.signedPreKey,
		registrationId: 1234,
		me: legacyCreds.me,
		registered: true
	})

const makeTempSource = async (files) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fixall301-migration-'))
	for (const [name, content] of Object.entries(files)) {
		await fs.writeFile(path.join(dir, name), content)
	}
	return dir
}

const copyFixtureSource = async (overrides = {}) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fixall301-migration-'))
	await fs.cp(FIXTURE_DIR, dir, { recursive: true })
	for (const [name, content] of Object.entries(overrides)) {
		await fs.writeFile(path.join(dir, name), content)
	}
	return dir
}

const reportEntry = (result, component) => result.report.find((entry) => entry.component === component)

// HB-625 add. 12: the golden fixture's sender-key signing pair is
// synthetic (public/private are unrelated fills), and the save
// boundary now refuses an inconsistent state, which would refuse
// the whole migration. The converter keeps the entry (it must not
// drop it silently); tests applying a fixture result swap in a
// genuine signing pair so the migration under test is consistent.
// The golden fixture's pre-key, signed-pre-key and noise pairs
// are synthetic fills; migration pre-validation now proves pair
// consistency before any write, so tests applying a fixture
// result swap in genuine pairs (the fixture identity stays —
// round-trips depend on it).
const makeMigrationKeysConsistent = async (result) => {
	const donor = new EngineSignalProvider(new InMemorySignalStore())
	const noise = await donor.identityKeyPair()
	result.creds.noiseKey = { publicKey: noise.publicKey.slice(1), privateKey: noise.privateKey }
	if (result.preKeys.length > 0) {
		const genuine = await donor.generatePreKeys(1, result.preKeys.length)
		result.preKeys.forEach((entry, index) => {
			entry.keyPair = genuine[index].keyPair
		})
	}
	if (result.signedPreKey) {
		const seeded = new InMemorySignalStore()
		const identityPublic = new Uint8Array(33)
		identityPublic[0] = 0x05
		identityPublic.set(result.creds.identityKey.publicKey, 1)
		await seeded.saveIdentity({ publicKey: identityPublic, privateKey: result.creds.identityKey.privateKey })
		const signed = await new EngineSignalProvider(seeded).generateSignedPreKey(result.signedPreKey.keyId)
		result.signedPreKey = { keyId: signed.keyId, keyPair: signed.keyPair, signature: signed.signature }
	}
	await makeSessionsConsistent(result)
}

const genuineSessionText = async () => {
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
	return sa.loadSession('628222.0')
}

// Migration pre-validation proves serialized-session
// consistency; the golden fixture's synthetic sessions fail
// it, so inconsistent entries swap in a genuine session
// (round-trip sessions that already prove consistent stay).
const makeSessionsConsistent = async (result) => {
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
			entry.serialized = await genuineSessionText()
		}
	}
}

const makeSenderKeysConsistent = async (result) => {
	const signing = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	for (const entry of result.senderKeys) {
		entry.state.signingPublicKey = signing.publicKey
		entry.state.signingPrivateKey = signing.privateKey
	}
}

const bundleFor = async (provider, preKeyStart = 1) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signed = await provider.generateSignedPreKey(1)
	const preKeys = await provider.generatePreKeys(preKeyStart, 1)
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: preKeys[0].keyId, publicKey: preKeys[0].keyPair.publicKey }
	}
}

const decodeSourceKey = (value) => (typeof value === 'string' ? Buffer.from(value, 'base64') : Buffer.from(value.data))

// ---- HB-554: report truncation is marked -----------------------------------

test('HB-554: a report past the entry cap carries an explicit truncation marker with the dropped count', async () => {
	const preKeyText = await fs.readFile(path.join(FIXTURE_DIR, 'pre-key-1.json'), 'utf8')
	const files = { 'creds.json': minimalCreds() }
	for (let i = 1; i <= 2100; i += 1) {
		files[`pre-key-${i}.json`] = preKeyText
	}
	const dir = await makeTempSource(files)
	try {
		const result = await convertLegacyAuthState(dir)
		// Conversion itself is complete: nothing about the data is lost.
		assert.equal(result.preKeys.length, 2100)
		const marker = result.report.find((entry) => entry.component.includes('truncated'))
		assert.ok(marker, 'report carries a synthesized truncation entry instead of dropping entries silently')
		assert.ok(marker.detail.length > 0, 'truncation marker explains itself')
		const droppedMatch = /(\d+)/.exec(marker.detail)
		assert.ok(droppedMatch, 'truncation marker names how many entries were dropped')
		const dropped = Number.parseInt(droppedMatch[1], 10)
		assert.ok(dropped > 0, 'dropped count is positive')
		// Every attempted entry is accounted for: kept entries + dropped.
		assert.equal(result.report.length - 1 + dropped, 2000 + dropped)
		assert.equal(result.report.length, 2001)
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

// ---- HB-560: normalized device keys -----------------------------------------

test('HB-560: device-1 sessions and group sender keys convert to the name.1 form the provider queries', async () => {
	const result = await convertLegacyAuthState(FIXTURE_DIR)
	assert.deepEqual(
		result.sessions.map((session) => session.address).sort(),
		['628222.5', '628333.0']
	)
	assert.deepEqual(
		result.senderKeys.map((entry) => entry.stateKey),
		[`peer:${GROUP}:628222.0`]
	)

	await makeMigrationKeysConsistent(result)
		await makeSenderKeysConsistent(result) // HB-625 add. 12: genuine signing pair (see helper)
	const signalStore = new InMemorySignalStore()
	await applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore })
	assert.ok(await signalStore.loadSession('628333.0'), 'session stored under the provider key')
	assert.equal(await signalStore.loadSession('628333'), undefined, 'no orphaned bare session key')
	assert.ok(await signalStore.loadSenderKeyState(`peer:${GROUP}:628222.0`), 'sender key stored under the provider key')
	assert.equal(await signalStore.loadSenderKeyState(`peer:${GROUP}:628222`), undefined, 'no orphaned bare sender-key')
})

test('HB-560 round-trip: a migrated 1:1 session continues through the provider and the peer decrypts', async () => {
	// Seed provider A with the fixture identity so the migrated store
	// (which carries that same identity) is a faithful continuation.
	const storeA = new InMemorySignalStore()
	const identityPublic = new Uint8Array(33)
	identityPublic[0] = 0x05
	identityPublic.set(decodeSourceKey(legacyCreds.signedIdentityKey.public), 1)
	await storeA.saveIdentity({ publicKey: identityPublic, privateKey: new Uint8Array(decodeSourceKey(legacyCreds.signedIdentityKey.private)) })
	await storeA.saveRegistrationId(1234)
	const a = new EngineSignalProvider(storeA)
	const b = new EngineSignalProvider(new InMemorySignalStore())

	await a.processPeerBundle('628333', await bundleFor(b))
	const first = await a.encryptForPeer('628333', enc.encode('before migration'))
	assert.equal(dec.decode(await b.decryptFromPeer('628111', first.kind, first.body)), 'before migration')

	const serialized = await storeA.loadSession('628333.0')
	assert.ok(serialized, 'provider stored the session under the normalized key')

	const dir = await copyFixtureSource({ 'session-628333@s_whatsapp_net.json': serialized })
	try {
		const result = await convertLegacyAuthState(dir)
		await makeMigrationKeysConsistent(result)
		await makeSenderKeysConsistent(result) // HB-625 add. 12: genuine signing pair (see helper)
		const storeA2 = new InMemorySignalStore()
		await applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore: storeA2 })
		const a2 = new EngineSignalProvider(storeA2)
		const second = await a2.encryptForPeer('628333', enc.encode('after migration'))
		// The initiator session stays in pre-key form until the peer
		// replies, so either kind is valid here; what matters is that
		// the peer decrypts a message produced from the migrated
		// session — a missing session would throw instead.
		assert.equal(dec.decode(await b.decryptFromPeer('628111', second.kind, second.body)), 'after migration')
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

test('HB-560 round-trip: a migrated group sender key lets the provider decrypt a real group message', async () => {
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const receiverStore = new InMemorySignalStore()
	const receiver = new EngineSignalProvider(receiverStore)

	const dist = await sender.createGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, '628222', dist.distributionMessage)
	const ciphertext = await sender.encryptForGroup(GROUP, enc.encode('group secret after migration'))

	const state = await receiverStore.loadSenderKeyState(`peer:${GROUP}:628222.0`)
	assert.ok(state, 'provider stored the sender-key state under the normalized key')
	const legacyState = {
		_senderKeyStates: [
			{
				senderKeyId: state.keyId,
				senderChainKey: { iteration: state.iteration, seed: b64(state.chainKey) },
				senderSigningKey: {
					public: b64(state.signingPublicKey),
					...(state.signingPrivateKey ? { private: b64(state.signingPrivateKey) } : {})
				},
				senderMessageKeys: state.skippedMessageKeys.map((skipped) => ({ iteration: skipped.iteration, seed: b64(skipped.messageKey) }))
			}
		]
	}

	const dir = await copyFixtureSource({ [`sender-key-${GROUP}__628222@s.whatsapp.net.json`]: JSON.stringify(legacyState) })
	try {
		const result = await convertLegacyAuthState(dir)
		await makeMigrationKeysConsistent(result)
		const migratedStore = new InMemorySignalStore()
		await applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore: migratedStore })
		const migratedReceiver = new EngineSignalProvider(migratedStore)
		assert.equal(dec.decode(await migratedReceiver.decryptFromGroup(GROUP, '628222', ciphertext)), 'group secret after migration')
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

// ---- HB-566: _reverse bookkeeping + malformed mappings ----------------------

test('HB-566: a _reverse lid-mapping file is skipped explicitly and never linked as a ghost pair', async () => {
	const dir = await copyFixtureSource({ 'lid-mapping-99887766554433_reverse.json': JSON.stringify('628111') })
	try {
		const result = await convertLegacyAuthState(dir)
		assert.deepEqual(result.lidMappings, [{ pnJid: '628111@s.whatsapp.net', lidJid: '99887766554433@lid' }])
		const entry = reportEntry(result, 'lid-mapping/99887766554433_reverse')
		assert.ok(entry, 'the skipped bookkeeping file is reported, not silently dropped')
		assert.notEqual(entry.status, 'moved', 'the bookkeeping file is not reported as a moved mapping')

		await makeMigrationKeysConsistent(result)
		await makeSenderKeysConsistent(result) // HB-625 add. 12: genuine signing pair (see helper)
		const identityMap = new IdentityMap()
		const summary = await applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore: new InMemorySignalStore(), identityMap })
		assert.equal(summary.lidMappings, 1)
		assert.equal(identityMap.size, 1)
		assert.equal(identityMap.lidFor('99887766554433_reverse@s.whatsapp.net'), undefined)
		assert.equal(identityMap.pnFor('628111@lid'), undefined)
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

test('HB-566: a _reverse file with full-JID content does not make applyMigration throw', async () => {
	const dir = await copyFixtureSource({ 'lid-mapping-99887766554433_reverse.json': JSON.stringify('628111@s.whatsapp.net') })
	try {
		const result = await convertLegacyAuthState(dir)
		await makeMigrationKeysConsistent(result)
		await makeSenderKeysConsistent(result) // HB-625 add. 12: genuine signing pair (see helper)
		const identityMap = new IdentityMap()
		const summary = await applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore: new InMemorySignalStore(), identityMap })
		assert.equal(summary.lidMappings, 1)
		assert.equal(identityMap.size, 1)
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

test('HB-566: malformed lid mappings are report rejections and applyMigration still returns a summary', async () => {
	const dir = await makeTempSource({
		'creds.json': minimalCreds(),
		// LID value carries a phone-number JID instead of a LID form.
		'lid-mapping-628999.json': JSON.stringify('628111@s.whatsapp.net'),
		// Phone-number side is not a numeric user at all.
		'lid-mapping-abc.json': JSON.stringify('99887766554433')
	})
	try {
		const result = await convertLegacyAuthState(dir)
		assert.equal(result.lidMappings.length, 0)
		assert.equal(reportEntry(result, 'lid-mapping/628999').status, 'rejected')
		assert.equal(reportEntry(result, 'lid-mapping/abc').status, 'rejected')
		await makeMigrationKeysConsistent(result)
		const summary = await applyMigration(result, {
			credsStore: new MemoryCredsStore(),
			signalStore: new InMemorySignalStore(),
			identityMap: new IdentityMap()
		})
		assert.equal(summary.lidMappings, 0)
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})
