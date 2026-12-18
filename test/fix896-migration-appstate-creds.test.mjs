// HB-1035 addendum 39 (batch 3.0.25, item 429): applyMigration
// writes the migrated app-state sync keys and collection
// versions into the persisted creds — the slots the client
// reads its app-state keys from. Without them a migrated
// registered session never finishes syncing and the server
// drops it after ~55 s (the diag. 11 field root).

import assert from 'node:assert/strict'
import { createHmac, hkdfSync } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { MemoryCredsStore } from '../dist/esm/kernel/session/index.js'
import { applyMigration, convertLegacyAuthState } from '../dist/esm/migration/index.js'
import { InMemorySignalStore } from '../dist/esm/signal/index.js'

const FIXTURE_DIR = fileURLToPath(new URL('./fixtures/migration/legacy-auth/', import.meta.url))

test('HB-1035 add. 39: a migrated directory lands its app-state keys and collections in the persisted creds', async () => {
	const result = await convertLegacyAuthState(FIXTURE_DIR)
	assert.equal(result.appStateSyncKeys.length, 1)
	assert.equal(result.appStateSyncVersions.length, 1)

	const credsStore = new MemoryCredsStore()
	const signalStore = new InMemorySignalStore()
	await applyMigration(result, { credsStore, signalStore })

	const stored = await credsStore.load()
	assert.ok(stored, 'creds persisted')
	assert.deepEqual(
		stored.appStateSyncKeys,
		result.appStateSyncKeys.map((entry) => ({ keyId: entry.keyId, keyData: Buffer.from(entry.keyData).toString('base64') })),
		'the migrated sync key is in the persisted creds'
	)
	assert.equal(Buffer.from(stored.appStateSyncKeys[0].keyData, 'base64').length, 32)
	const collection = stored.appStateCollections?.regular_low
	assert.ok(collection, 'the migrated collection is in the persisted creds')
	assert.equal(collection.version, 7)
	assert.equal(Buffer.from(collection.hash, 'base64').length, 128)
	assert.equal(Object.keys(collection.indexValueMap).length, 1)
})

test('HB-1035 add. 39: a hand-built result with non-32-byte keyData refuses before any write', async () => {
	const result = await convertLegacyAuthState(FIXTURE_DIR)
	const poisoned = {
		...result,
		appStateSyncKeys: [{ keyId: result.appStateSyncKeys[0].keyId, keyIdBytes: result.appStateSyncKeys[0].keyIdBytes, keyData: new Uint8Array(64).fill(9) }]
	}
	const credsStore = new MemoryCredsStore()
	const signalStore = new InMemorySignalStore()
	await assert.rejects(
		applyMigration(poisoned, { credsStore, signalStore }),
		(error) => error?.code === 'migration/bad-result',
		'oversize keyData is a structured bad-result refusal'
	)
	assert.equal(await credsStore.load(), undefined, 'nothing was written')
})

test('HB-1035 add. 39: BufferJSON-shaped version records normalize into creds collections', async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix896-'))
	try {
		await fs.cp(FIXTURE_DIR, dir, { recursive: true })
		const macKey = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 13 + 6) % 256))
		const macValue = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 17 + 8) % 256))
		// HB-593 add. 9 (3.0.28): the hash must fold from
		// the index map or the creds boundary heals it away.
		const hash = Buffer.alloc(128)
		const expanded = Buffer.from(hkdfSync('sha256', macValue, new Uint8Array(0), Buffer.from('WhatsApp Patch Integrity', 'utf8'), 128))
		for (let at = 0; at < 128; at += 2) {
			hash.writeUInt16LE((hash.readUInt16LE(at) + expanded.readUInt16LE(at)) & 0xffff, at)
		}
		await fs.writeFile(
			path.join(dir, 'app-state-sync-version-regular_low.json'),
			JSON.stringify({
				version: 9,
				hash: { type: 'Buffer', data: hash.toString('base64') },
				indexValueMap: { [macKey.toString('base64')]: { type: 'Buffer', data: macValue.toString('base64') } }
			})
		)
		const result = await convertLegacyAuthState(dir)
		const credsStore = new MemoryCredsStore()
		const signalStore = new InMemorySignalStore()
		await applyMigration(result, { credsStore, signalStore })
		const stored = await credsStore.load()
		assert.equal(stored.appStateCollections?.regular_low?.version, 9)
		assert.equal(stored.appStateCollections?.regular_low?.hash, hash.toString('base64'))
		assert.equal(stored.appStateCollections?.regular_low?.indexValueMap?.[macKey.toString('base64')], macValue.toString('base64'))
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})
