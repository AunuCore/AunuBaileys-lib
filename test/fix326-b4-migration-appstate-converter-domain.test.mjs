// Item 136 (HB-975 add. 75): the app-state converter
// budgets (256/256, keyData up to 4096 bytes, unvalidated
// version records) did not mirror the creds domain, so
// components reported moved and then vetoed the whole
// migration at apply. The converter now rejects per file
// outside the creds domain.

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { MemoryCredsStore } from '../dist/esm/kernel/session/index.js'
import { applyMigration, convertLegacyAuthState } from '../dist/esm/migration/index.js'
import { InMemorySignalStore } from '../dist/esm/signal/index.js'

const withFixtureDir = async (mutate) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix326-b4-136-'))
	try {
		await fs.cp(fileURLToPath(new URL('./fixtures/migration/legacy-auth/', import.meta.url)), dir, { recursive: true })
		await mutate(dir)
		return await convertLegacyAuthState(dir)
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
}

test('item 136: a 64-byte keyData rejects per file instead of vetoing apply', async () => {
	const result = await withFixtureDir(async (dir) => {
		await fs.writeFile(
			path.join(dir, 'app-state-sync-key-O0JJUFde.json'),
			JSON.stringify({ keyData: Buffer.alloc(64, 9).toString('base64') })
		)
	})
	assert.equal(result.appStateSyncKeys.length, 0)
	assert.ok(result.report.some((entry) => entry.component.startsWith('app-state-sync-key/') && entry.status === 'rejected'))
	await applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore: new InMemorySignalStore() })
})

test('item 136: the 17th app-state key rejects at the creds cap', async () => {
	const result = await withFixtureDir(async (dir) => {
		for (let n = 0; n < 17; n += 1) {
			const keyId = Buffer.from([n + 1, 2, 3]).toString('base64')
			await fs.writeFile(
				path.join(dir, `app-state-sync-key-${keyId}.json`),
				JSON.stringify({ keyData: Buffer.from(Array.from({ length: 32 }, (_, i) => ((n + 1) * 37 + i * 13 + 7) & 0xff)).toString('base64') })
			)
		}
	})
	assert.equal(result.appStateSyncKeys.length, 16, 'at most the creds cap moves')
	await applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore: new InMemorySignalStore() })
})

test('item 136: a version record outside the creds domain rejects per file', async () => {
	const result = await withFixtureDir(async (dir) => {
		await fs.writeFile(path.join(dir, 'app-state-sync-version-regular_low.json'), JSON.stringify({ version: 7 }))
	})
	assert.equal(result.appStateSyncVersions.length, 0, 'a hash-less version record does not move')
	await applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore: new InMemorySignalStore() })
})
