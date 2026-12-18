// Regression tests for the migration converter:
// HB-578 — distinct source files that decode to the SAME destination
//   key must not all be reported `moved`: the first entry is kept, the
//   collision is reported as a rejection, and the apply summary counts
//   only entries that actually land in the stores (no phantom counts).
// HB-579 — numeric filename parts are range-sanitised at the boundary
//   (device 0-255, pre-key id a plain decimal within the provider key
//   id range); out-of-range values are rejected, never `moved` under
//   a key the provider can never query.
// HB-560 facet (peer identities) — creds `signalIdentities` identifiers
//   are normalised to the provider `name.device` form like sessions
//   and sender keys already are; JID-shaped names and colon-device
//   strings must not be stored verbatim, and duplicates are visible.

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { MemoryCredsStore } from '../dist/esm/kernel/session/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { applyMigration, convertLegacyAuthState } from '../dist/esm/migration/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { assertSerializedSessionConsistent } from '../dist/esm/signal/signal-store.js'

const FIXTURE_DIR = fileURLToPath(new URL('./fixtures/migration/legacy-auth/', import.meta.url))
const GROUP = '120363012345678901@g.us'

const legacyCreds = JSON.parse(await fs.readFile(path.join(FIXTURE_DIR, 'creds.json'), 'utf8'))

const copyFixtureSource = async (overrides = {}) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fixpost-migration-'))
	await fs.cp(FIXTURE_DIR, dir, { recursive: true })
	for (const [name, content] of Object.entries(overrides)) {
		await fs.writeFile(path.join(dir, name), content)
	}
	return dir
}

const credsOnlySource = async (signalIdentities) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fixpost-migration-'))
	const creds = { ...legacyCreds, signalIdentities }
	await fs.writeFile(path.join(dir, 'creds.json'), JSON.stringify(creds))
	return dir
}

const entriesFor = (result, component) => result.report.filter((entry) => entry.component === component)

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
const fixtureKey = legacyCreds.signalIdentities[0].identifierKey
const otherKey = { type: 'Buffer', data: [5, ...Array.from({ length: 32 }, (_, i) => 200 - i)] }

// ---- HB-578: destination-key collisions ------------------------------------

test('HB-578: two session files decoding to one address keep one record and report the collision', async () => {
	const dir = await copyFixtureSource({
		'session-628333-0@s_whatsapp_net.json': JSON.stringify({ version: 99, marker: 'COLLIDER' })
	})
	try {
		const result = await convertLegacyAuthState(dir)
		const forAddress = result.sessions.filter((entry) => entry.address === '628333.0')
		assert.equal(forAddress.length, 1, 'exactly one session record may claim address 628333.0')
		assert.deepEqual(
			entriesFor(result, 'session/628333.0').map((entry) => entry.status).sort(),
			['moved', 'rejected'],
			'the collision must be visible as a rejection, not a second moved'
		)

		await makeMigrationKeysConsistent(result)
		await makeSenderKeysConsistent(result) // HB-625 add. 12: genuine signing pair (see helper)
		const store = new InMemorySignalStore()
		const summary = await applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore: store })
		assert.equal(summary.sessions, 2, 'summary counts only sessions that land in the store')
		assert.equal(await store.loadSession('628333.0'), forAddress[0].serialized)
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

test('HB-578: pre-key-01 colliding with pre-key-1 keeps one record and reports the collision', async () => {
	const pk2 = await fs.readFile(path.join(FIXTURE_DIR, 'pre-key-2.json'), 'utf8')
	const dir = await copyFixtureSource({ 'pre-key-01.json': pk2 })
	try {
		const result = await convertLegacyAuthState(dir)
		assert.equal(result.preKeys.filter((entry) => entry.keyId === 1).length, 1)
		assert.deepEqual(
			entriesFor(result, 'pre-key/1').map((entry) => entry.status).sort(),
			['moved', 'rejected']
		)

		await makeMigrationKeysConsistent(result)
		await makeSenderKeysConsistent(result) // HB-625 add. 12: genuine signing pair (see helper)
		const store = new InMemorySignalStore()
		const summary = await applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore: store })
		assert.equal(summary.preKeys, 2)
		assert.deepEqual(await store.preKeyIds(), [1, 2])
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

test('HB-578: two sender-key spellings decoding to one state key keep one state and report the collision', async () => {
	const senderText = await fs.readFile(path.join(FIXTURE_DIR, `sender-key-${GROUP}__628222@s.whatsapp.net.json`), 'utf8')
	const mutated = JSON.parse(senderText)
	mutated._senderKeyStates[0].senderKeyId = 888
	const dir = await copyFixtureSource({
		[`sender-key-${GROUP}__628222:0@s.whatsapp.net.json`]: JSON.stringify(mutated)
	})
	try {
		const result = await convertLegacyAuthState(dir)
		assert.equal(result.senderKeys.length, 1, 'one state may claim the shared state key')
		const groupEntries = result.report.filter((entry) => entry.component === `sender-key/${GROUP}`)
		assert.deepEqual(groupEntries.map((entry) => entry.status).sort(), ['moved', 'rejected'])

		await makeMigrationKeysConsistent(result)
		await makeSenderKeysConsistent(result) // HB-625 add. 12: genuine signing pair (see helper)
		const store = new InMemorySignalStore()
		const summary = await applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore: store })
		assert.equal(summary.senderKeys, 1)
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

test('HB-578: two LID mappings sharing one LID keep the first pair and report the collision', async () => {
	const dir = await copyFixtureSource({ 'lid-mapping-628999.json': JSON.stringify('99887766554433@lid') })
	try {
		const result = await convertLegacyAuthState(dir)
		assert.equal(result.lidMappings.length, 1)
		assert.deepEqual(result.lidMappings[0], { pnJid: '628111@s.whatsapp.net', lidJid: '99887766554433@lid' })
		assert.equal(entriesFor(result, 'lid-mapping/628999')[0]?.status, 'rejected')

		await makeMigrationKeysConsistent(result)
		await makeSenderKeysConsistent(result) // HB-625 add. 12: genuine signing pair (see helper)
		const map = new IdentityMap()
		const summary = await applyMigration(result, {
			credsStore: new MemoryCredsStore(),
			signalStore: new InMemorySignalStore(),
			identityMap: map
		})
		assert.equal(summary.lidMappings, 1, 'summary must match what the identity map actually holds')
		assert.equal(map.size, 1)
		assert.equal(map.lidFor('628111@s.whatsapp.net'), '99887766554433@lid')
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

test('HB-578: applyMigration summary counts distinct destination keys even for a hand-built result', async () => {
	const dir = await copyFixtureSource()
	try {
		const result = await convertLegacyAuthState(dir)
		const first = result.sessions[0]
		result.sessions.push({ address: first.address, serialized: '{"version":100}' })
		await makeMigrationKeysConsistent(result)
		await makeSenderKeysConsistent(result) // HB-625 add. 12: genuine signing pair (see helper)
		const store = new InMemorySignalStore()
		const summary = await applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore: store })
		assert.equal(summary.sessions, result.sessions.length - 1)
		assert.equal(await store.loadSession(first.address), first.serialized, 'the first record wins; no silent overwrite')
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

// ---- HB-579: range sanitisation at the filename boundary -------------------

test('HB-579: session device 300 is rejected, not moved under an unreachable key', async () => {
	const dir = await copyFixtureSource({ 'session-628444-300@s_whatsapp_net.json': JSON.stringify({ version: 2 }) })
	try {
		const result = await convertLegacyAuthState(dir)
		assert.equal(result.sessions.some((entry) => entry.address.startsWith('628444')), false)
		const entry = result.report.find((e) => e.component.startsWith('session/628444'))
		assert.equal(entry?.status, 'rejected')
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

test('HB-579: session device with 20 digits is rejected instead of collapsing into a fabricated address', async () => {
	const dir = await copyFixtureSource({
		'session-628555-99999999999999999999@s_whatsapp_net.json': JSON.stringify({ version: 2 })
	})
	try {
		const result = await convertLegacyAuthState(dir)
		assert.equal(result.sessions.some((entry) => entry.address.startsWith('628555')), false)
		const entry = result.report.find((e) => e.component.startsWith('session/628555'))
		assert.equal(entry?.status, 'rejected')
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

test('HB-579: pre-key ids that are not plain in-range decimals are rejected', async () => {
	const pk1 = await fs.readFile(path.join(FIXTURE_DIR, 'pre-key-1.json'), 'utf8')
	const dir = await copyFixtureSource({
		'pre-key-99999999999999999999.json': pk1,
		'pre-key-1e20.json': pk1
	})
	try {
		const result = await convertLegacyAuthState(dir)
		assert.deepEqual(result.preKeys.map((entry) => entry.keyId), [1, 2], 'only the fixture pre-keys move')
		assert.equal(entriesFor(result, 'pre-key/99999999999999999999')[0]?.status, 'rejected')
		assert.equal(entriesFor(result, 'pre-key/1e20')[0]?.status, 'rejected')
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

test('HB-579: sender-key device 300 is rejected, not moved under an unreachable state key', async () => {
	const senderText = await fs.readFile(path.join(FIXTURE_DIR, `sender-key-${GROUP}__628222@s.whatsapp.net.json`), 'utf8')
	const dir = await copyFixtureSource({ [`sender-key-${GROUP}__628777:300@s.whatsapp.net.json`]: senderText })
	try {
		const result = await convertLegacyAuthState(dir)
		assert.equal(result.senderKeys.some((entry) => entry.stateKey.includes('628777')), false)
		const entry = result.report.find((e) => e.component === `sender-key/${GROUP}` && e.status === 'rejected')
		assert.ok(entry, 'the out-of-range sender key must be reported as rejected')
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

// ---- HB-560 facet: peer identity normalisation -----------------------------

test('HB-560 facet: a JID-shaped record name is normalised to name.device, not suffixed after the server', async () => {
	const dir = await credsOnlySource([{ identifier: { name: '628222@s.whatsapp.net', deviceId: 5 }, identifierKey: fixtureKey }])
	try {
		const result = await convertLegacyAuthState(dir)
		assert.deepEqual(result.peerIdentities.map((entry) => entry.identifier), ['628222.5'])
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

test('HB-560 facet: a colon-device string identifier is normalised and the pin is reachable under name.device', async () => {
	const dir = await credsOnlySource([{ identifier: '628222:5@s.whatsapp.net', identityKey: fixtureKey }])
	try {
		const result = await convertLegacyAuthState(dir)
		assert.deepEqual(result.peerIdentities.map((entry) => entry.identifier), ['628222.5'])

		const store = new InMemorySignalStore()
		await makeMigrationKeysConsistent(result)
		await applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore: store })
		assert.ok(await store.loadPeerIdentity('628222.5'), 'the migrated pin must live under the provider key')
		assert.equal(await store.loadPeerIdentity('628222:5@s.whatsapp.net'), undefined)
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

test('HB-560 facet: duplicate peer identity entries keep the first pin and report the duplicate visibly', async () => {
	const dir = await credsOnlySource([
		{ identifier: { name: '628222', deviceId: 5 }, identifierKey: fixtureKey },
		{ identifier: { name: '628222', deviceId: 5 }, identifierKey: otherKey }
	])
	try {
		const result = await convertLegacyAuthState(dir)
		assert.equal(result.peerIdentities.length, 1, 'one pin per identifier')
		assert.equal(Buffer.from(result.peerIdentities[0].identityKey)[1], Buffer.from(fixtureKey.data)[1], 'the first pin wins')

		const store = new InMemorySignalStore()
		await makeMigrationKeysConsistent(result)
		const summary = await applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore: store })
		assert.equal(summary.peerIdentities, 1)
		assert.equal(Buffer.from(await store.loadPeerIdentity('628222.5'))[1], Buffer.from(fixtureKey.data)[1])

		const duplicateNote = result.report.find((entry) => entry.component.includes('signal-identities') && entry.status === 'rejected')
		assert.ok(duplicateNote, 'the duplicate must be visible in the report')
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

test('HB-560 facet: a peer identity with deviceId 300 is rejected as out of range', async () => {
	const dir = await credsOnlySource([{ identifier: { name: '628222', deviceId: 300 }, identifierKey: fixtureKey }])
	try {
		const result = await convertLegacyAuthState(dir)
		assert.equal(result.peerIdentities.length, 0)
		const entry = result.report.find((e) => e.component === 'creds/signal-identities' && e.status === 'rejected')
		assert.ok(entry, 'the out-of-range pin must be reported as rejected')
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})
