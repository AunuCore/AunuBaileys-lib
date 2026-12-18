// fix328-fix1197-migration-legacy-appstate.test.mjs — batch
// 3.0.28 G1 item 31 (HB-975 addendum 84): genuine 2.x
// app-state-sync-version files store the LT hash as
// BufferJSON carrying 172 bytes of base64 TEXT (double
// encoded, not the raw 128 bytes) and indexValueMap
// values wrapped as { valueMac: ... }. The migration gate
// demanded a raw 128-byte hash and bare MAC values, so
// every genuine collection record was rejected and sync
// started from an empty basis. The converter (and apply)
// must decode the donor shapes before the canonical
// domain test: double-decode the hash (BufferJSON
// data-string and data-array forms) and unwrap valueMac.

import assert from 'node:assert/strict'
import { createHmac, hkdfSync } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { MemoryCredsStore } from '../dist/esm/kernel/session/index.js'
import { applyMigration, convertLegacyAuthState } from '../dist/esm/migration/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const FIXTURE_CREDS = new URL('./fixtures/migration/legacy-auth/creds.json', import.meta.url)

const genuineProvider = new EngineSignalProvider(new InMemorySignalStore())
const genuineIdentity = await genuineProvider.identityKeyPair()
const genuineBundle = await genuineProvider.ownPreKeyBundle({ oneTimeCount: 1 })
const genuineNoise = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()

const writeFixtureCreds = async (dir) => {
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
	await fs.writeFile(path.join(dir, 'creds.json'), JSON.stringify(creds))
}

const MAC_KEY = Buffer.alloc(32, 0x11)
const MAC_VALUE = Buffer.alloc(32, 0x22)

// The LT hash the creds boundary proves coherent: each
// value MAC expanded by HMAC blocks, added limb-wise
// (uint16 big-endian, mod 2^16) into 128 bytes. An
// incoherent hash is healed away at the creds boundary,
// so the fixture must fold honestly.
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

// A 128-byte LT hash whose base64 text is exactly 172
// bytes — the genuine 2.x double-encoded shape.
const HASH_BYTES = foldHash([MAC_VALUE])
const HASH_TEXT = HASH_BYTES.toString('base64')

const versionFile = (hashField, mapValue) => ({
	version: 7,
	hash: hashField,
	indexValueMap: { [MAC_KEY.toString('base64')]: mapValue }
})

const runCase = async (record) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix328-migration-'))
	await writeFixtureCreds(dir)
	await fs.writeFile(path.join(dir, 'app-state-sync-version-regular_high.json'), JSON.stringify(record))
	const result = await convertLegacyAuthState(dir)
	const entry = result.report.find((line) => line.component === 'app-state-sync-version/regular_high')
	return { result, entry }
}

test('fix1197: double-encoded hash (BufferJSON data-string) + valueMac-wrapped map value migrate', async () => {
	assert.equal(HASH_TEXT.length, 172)
	const record = versionFile(
		{ type: 'Buffer', data: Buffer.from(HASH_TEXT, 'utf8').toString('base64') },
		{ valueMac: { type: 'Buffer', data: MAC_VALUE.toString('base64') } }
	)
	const { result, entry } = await runCase(record)
	assert.equal(entry?.status, 'moved', entry?.detail)
	assert.equal(result.appStateSyncVersions.length, 1)

	const credsStore = new MemoryCredsStore()
	await applyMigration(result, { credsStore, signalStore: new InMemorySignalStore() })
	const creds = await credsStore.load()
	assert.equal(creds?.appStateCollections?.regular_high?.version, 7)
	assert.equal(creds?.appStateCollections?.regular_high?.hash, HASH_TEXT)
	assert.equal(creds?.appStateCollections?.regular_high?.indexValueMap[MAC_KEY.toString('base64')], MAC_VALUE.toString('base64'))
})

test('fix1197: double-encoded hash (BufferJSON data-array of text bytes) migrates too', async () => {
	const record = versionFile(
		{ type: 'Buffer', data: [...Buffer.from(HASH_TEXT, 'utf8')] },
		{ valueMac: [...MAC_VALUE] }
	)
	const { result, entry } = await runCase(record)
	assert.equal(entry?.status, 'moved', entry?.detail)
	assert.equal(result.appStateSyncVersions.length, 1)
})

test('fix1197: controls — canonical raw hash still migrates; garbage hash still rejected', async () => {
	const canonical = versionFile({ type: 'Buffer', data: HASH_TEXT }, MAC_VALUE.toString('base64'))
	const okCase = await runCase(canonical)
	assert.equal(okCase.entry?.status, 'moved', okCase.entry?.detail)

	const garbage = versionFile({ type: 'Buffer', data: Buffer.alloc(64, 9).toString('base64') }, MAC_VALUE.toString('base64'))
	const badCase = await runCase(garbage)
	assert.equal(badCase.entry?.status, 'rejected')
	assert.equal(badCase.result.appStateSyncVersions.length, 0)
})
