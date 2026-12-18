import { hkdfSync } from 'node:crypto'
// fix327-c2-migration.test.mjs — batch 3.0.27 cluster C2 items 20
// (HB-627 add. 25, fix1086), 21 (HB-975 add. 79, fix1087), 22
// (HB-975 add. 80, fix1088), 23 (HB-975 add. 81, fix1089) and 86
// (HB-975 add. 82, fix1152).
//
// fix1086: sparse dropped skipped keys built >256 evicted ranges and
// the whole sender-key state was rejected instead of coarsened.
// fix1087: a leading-zero LID/PN user passed conversion and apply
// pre-validation, then link() refused after every write had landed.
// fix1088: LID collision dedup keyed on raw JID strings, so a hosted
// spelling of the same PN displaced the first pair silently.
// fix1089: a leading-zero numeric peer name was stored verbatim at a
// ghost address the provider never queries.
// fix1152: the app-state collection conflict verdict compared only
// version+hash, silently overwriting a divergent indexValueMap.
// Trials fail without the fixes; controls pin valid paths.

import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { IdentityMap } from '../dist/esm/identity/index.js'
import { MemoryCredsStore } from '../dist/esm/kernel/session/index.js'
import { applyMigration, convertLegacyAuthState } from '../dist/esm/migration/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const FIXTURE_CREDS = new URL('./fixtures/migration/legacy-auth/creds.json', import.meta.url)
const GROUP = '120363012345678901@g.us'
const b64 = (bytes) => Buffer.from(bytes).toString('base64')
const pattern = (seed) => Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + seed) % 256)
// HB-593 add. 9 (3.0.28): the collection hash must fold
// from its index map or the creds boundary heals it away.
const foldHash = (valueMacs) => {
	const hash = Buffer.alloc(128)
	for (const valueMac of valueMacs) {
		const expanded = Buffer.from(hkdfSync('sha256', valueMac, new Uint8Array(0), Buffer.from('WhatsApp Patch Integrity', 'utf8'), 128))
		for (let at = 0; at < 128; at += 2) {
			hash.writeUInt16LE((hash.readUInt16LE(at) + expanded.readUInt16LE(at)) & 0xffff, at)
		}
	}

	return hash
}

const genuineProvider = new EngineSignalProvider(new InMemorySignalStore())
const genuineIdentity = await genuineProvider.identityKeyPair()
const genuineBundle = await genuineProvider.ownPreKeyBundle({ oneTimeCount: 1 })
const genuineNoise = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
const genuineSigning = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()

const writeFixtureCreds = async (dir, mutate) => {
	const creds = JSON.parse(await fs.readFile(FIXTURE_CREDS, 'utf8'))
	creds.signedIdentityKey = {
		public: { type: 'Buffer', data: [...genuineIdentity.publicKey.slice(1)] },
		private: { type: 'Buffer', data: [...genuineIdentity.privateKey] }
	}
	creds.noiseKey = {
		public: { type: 'Buffer', data: [...genuineNoise.publicKey.slice(1)] },
		private: { type: 'Buffer', data: [...genuineNoise.privateKey] }
	}
	creds.signedPreKey = {
		keyId: genuineBundle.signedPreKey.keyId,
		keyPair: {
			public: { type: 'Buffer', data: [...genuineBundle.signedPreKey.keyPair.publicKey.slice(1)] },
			private: { type: 'Buffer', data: [...genuineBundle.signedPreKey.keyPair.privateKey] }
		},
		signature: { type: 'Buffer', data: [...genuineBundle.signedPreKey.signature] }
	}
	if (mutate) mutate(creds)
	await fs.writeFile(path.join(dir, 'creds.json'), JSON.stringify(creds))
}

const withDir = async (files, run, mutateCreds) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix327-c2-migration-'))
	try {
		await writeFixtureCreds(dir, mutateCreds)
		for (const [name, content] of Object.entries(files)) {
			await fs.writeFile(path.join(dir, name), typeof content === 'string' ? content : JSON.stringify(content))
		}
		return await run(dir)
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
}

const legacySenderKeyRecord = ({ keyId = 7, iteration = 3, skipped = [] } = {}) => ({
	_senderKeyStates: [
		{
			senderKeyId: keyId,
			senderChainKey: { iteration, seed: b64(pattern(3)) },
			senderSigningKey: { public: b64(genuineSigning.publicKey), private: b64(genuineSigning.privateKey) },
			senderMessageKeys: skipped.map((entryIteration) => ({ iteration: entryIteration, seed: b64(pattern(5)) }))
		}
	]
})

const genuineResult = () => ({
	creds: {
		identityKey: { publicKey: genuineIdentity.publicKey.slice(1), privateKey: genuineIdentity.privateKey },
		noiseKey: { publicKey: genuineNoise.publicKey.slice(1), privateKey: genuineNoise.privateKey },
		registrationId: 1234
	},
	preKeys: genuineBundle.preKeys.map((record) => ({
		keyId: record.keyId,
		keyPair: { publicKey: record.keyPair.publicKey.slice(1), privateKey: record.keyPair.privateKey }
	})),
	signedPreKey: {
		keyId: genuineBundle.signedPreKey.keyId,
		keyPair: {
			publicKey: genuineBundle.signedPreKey.keyPair.publicKey.slice(1),
			privateKey: genuineBundle.signedPreKey.keyPair.privateKey
		},
		signature: genuineBundle.signedPreKey.signature
	},
	sessions: [],
	peerIdentities: [],
	senderKeys: [],
	appStateSyncKeys: [],
	appStateSyncVersions: [],
	lidMappings: [],
	report: []
})

test('fix1086 (HB-627 add. 25): sparse dropped skipped keys coarsen instead of rejecting the state', async () => {
	const skipped = Array.from({ length: 600 }, (_, i) => i * 2)
	const { result, entry } = await withDir(
		{ [`sender-key-${GROUP}__628222@s.whatsapp.net.json`]: legacySenderKeyRecord({ iteration: 1300, skipped }) },
		async (dir) => {
			const converted = await convertLegacyAuthState(dir)
			return { result: converted, entry: converted.report.find((item) => item.component === `sender-key/${GROUP}`) }
		}
	)
	assert.equal(entry?.status, 'moved')
	assert.equal(result.senderKeys.length, 1)
	const state = result.senderKeys[0].state
	assert.equal(state.skippedMessageKeys.length, 200)
	assert.ok(state.skippedEvictedRanges.length <= 256, `ranges coarsened to the cap, saw ${state.skippedEvictedRanges.length}`)
	assert.equal(state.skippedEvictedThrough, 798, 'the watermark still names the last dropped iteration')
})

test('fix1086 control: dense dropped skipped keys still move with one range', async () => {
	const skipped = Array.from({ length: 201 }, (_, i) => i + 1)
	const { result, entry } = await withDir(
		{ [`sender-key-${GROUP}__628222@s.whatsapp.net.json`]: legacySenderKeyRecord({ iteration: 300, skipped }) },
		async (dir) => {
			const converted = await convertLegacyAuthState(dir)
			return { result: converted, entry: converted.report.find((item) => item.component === `sender-key/${GROUP}`) }
		}
	)
	assert.equal(entry?.status, 'moved')
	assert.deepEqual(result.senderKeys[0].state.skippedEvictedRanges, [{ from: 1, through: 1 }])
})

test('fix1087 (HB-975 add. 79): a leading-zero LID mapping user is rejected at conversion', async () => {
	const result = await withDir({ 'lid-mapping-00628111.json': '"9001@lid"' }, (dir) => convertLegacyAuthState(dir))
	const entry = result.report.find((item) => item.component === 'lid-mapping/00628111')
	assert.equal(entry?.status, 'rejected')
	assert.equal(result.lidMappings.length, 0)
})

test('fix1087 (HB-975 add. 79): a leading-zero mapping is refused before any apply write', async () => {
	const result = genuineResult()
	result.lidMappings = [{ pnJid: '00628111@s.whatsapp.net', lidJid: '9001@lid' }]
	const credsStore = new MemoryCredsStore()
	const signalStore = new InMemorySignalStore()
	await assert.rejects(
		applyMigration(result, { credsStore, signalStore, identityMap: new IdentityMap() }),
		(err) => err && err.code === 'migration/bad-result'
	)
	assert.equal(await credsStore.load(), undefined, 'creds must not land before the refusal')
	assert.equal(await signalStore.loadIdentity(), undefined, 'identity must not land before the refusal')
})

test('fix1087 control: a canonical mapping converts and applies', async () => {
	const result = await withDir({ 'lid-mapping-628111.json': '"9001@lid"' }, (dir) => convertLegacyAuthState(dir))
	assert.equal(result.lidMappings.length, 1)
	const identityMap = new IdentityMap()
	const summary = await applyMigration(result, {
		credsStore: new MemoryCredsStore(),
		signalStore: new InMemorySignalStore(),
		identityMap
	})
	assert.equal(summary.lidMappings, 1)
	assert.equal(identityMap.pnFor('9001@lid'), '628111@s.whatsapp.net')
})

test('fix1088 (HB-975 add. 80): a hosted spelling of the same PN collides canonically', async () => {
	const result = await withDir(
		{
			'lid-mapping-628111.json': '"9001@lid"',
			'lid-mapping-628111@hosted.json': '"9002@lid"'
		},
		(dir) => convertLegacyAuthState(dir)
	)
	assert.equal(result.lidMappings.length, 1, 'the second spelling is a collision, not a second mapping')
	const identityMap = new IdentityMap()
	const summary = await applyMigration(result, {
		credsStore: new MemoryCredsStore(),
		signalStore: new InMemorySignalStore(),
		identityMap
	})
	assert.equal(summary.lidMappings, 1)
	assert.equal(identityMap.lidFor('628111@s.whatsapp.net'), '9001@lid', 'the first pair is kept')
})

test('fix1088 (HB-975 add. 80): apply counts canonical collisions once', async () => {
	const result = genuineResult()
	result.lidMappings = [
		{ pnJid: '628111@s.whatsapp.net', lidJid: '9001@lid' },
		{ pnJid: '628111@hosted', lidJid: '9002@lid' }
	]
	const identityMap = new IdentityMap()
	const summary = await applyMigration(result, {
		credsStore: new MemoryCredsStore(),
		signalStore: new InMemorySignalStore(),
		identityMap
	})
	assert.equal(summary.lidMappings, 1)
	assert.equal(identityMap.lidFor('628111@s.whatsapp.net'), '9001@lid')
})

test('fix1089 (HB-975 add. 81): a leading-zero peer name lands at the canonical provider address', async () => {
	const result = await withDir(
		{ [`sender-key-${GROUP}__00628222@s.whatsapp.net.json`]: legacySenderKeyRecord() },
		(dir) => convertLegacyAuthState(dir),
		(creds) => {
			creds.signalIdentities = [{ identifier: { name: '00628222', deviceId: 5 }, identityKey: b64(genuineSigning.publicKey) }]
		}
	)
	assert.equal(result.senderKeys.length, 1)
	assert.equal(result.senderKeys[0].stateKey, `peer:${GROUP}:628222.0`)
	assert.deepEqual(
		result.peerIdentities.map((pin) => pin.identifier),
		['628222.5']
	)
})

test('fix1152 (HB-975 add. 82): same version+hash with a divergent indexValueMap refuses the apply', async () => {
	const hash = b64(foldHash([pattern(11)]))
	const mapKey = b64(pattern(9))
	const result = genuineResult()
	result.creds = {
		...result.creds,
		appStateCollections: { regular_low: { version: 5, hash, indexValueMap: { [mapKey]: b64(pattern(11)) } } }
	}
	result.appStateSyncVersions = [
		{
			collection: 'regular_low',
			version: 5,
			serialized: JSON.stringify({ version: 5, hash, indexValueMap: { [mapKey]: b64(pattern(13)) } })
		}
	]
	const credsStore = new MemoryCredsStore()
	await assert.rejects(
		applyMigration(result, { credsStore, signalStore: new InMemorySignalStore() }),
		(err) => err && err.code === 'migration/bad-result'
	)
	assert.equal(await credsStore.load(), undefined, 'creds must not land before the refusal')
})

test('fix1152 control: an identical indexValueMap under the same version+hash applies', async () => {
	const hash = b64(foldHash([pattern(11)]))
	const mapKey = b64(pattern(9))
	const map = { [mapKey]: b64(pattern(11)) }
	const result = genuineResult()
	result.creds = { ...result.creds, appStateCollections: { regular_low: { version: 5, hash, indexValueMap: map } } }
	result.appStateSyncVersions = [
		{ collection: 'regular_low', version: 5, serialized: JSON.stringify({ version: 5, hash, indexValueMap: map }) }
	]
	const credsStore = new MemoryCredsStore()
	await applyMigration(result, { credsStore, signalStore: new InMemorySignalStore() })
	const loaded = await credsStore.load()
	assert.deepEqual(loaded.appStateCollections.regular_low.indexValueMap, map)
})
