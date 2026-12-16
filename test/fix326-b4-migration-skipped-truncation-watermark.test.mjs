// Item 139 (HB-627 add. 23): converter truncation of
// skipped keys past 200 dropped the oldest iterations
// without an eviction watermark, so a redelivery at a
// dropped iteration classified as a replay. Truncation
// now records the watermark and ranges, and the report
// names the dropped count.

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { convertLegacyAuthState } from '../dist/esm/migration/index.js'

test('item 139: truncating 250 skipped keys records the eviction watermark', async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix326-b4-139-'))
	try {
		const fixtureDir = fileURLToPath(new URL('./fixtures/migration/legacy-auth/', import.meta.url))
		await fs.cp(fixtureDir, dir, { recursive: true })
		const record = JSON.parse(
			await fs.readFile(path.join(fixtureDir, 'sender-key-120363012345678901@g.us__628222@s.whatsapp.net.json'), 'utf8')
		)
		const state = record._senderKeyStates[0]
		state.senderChainKey.iteration = 300
		state.senderMessageKeys = Array.from({ length: 250 }, (_, iteration) => ({
			iteration,
			seed: Buffer.alloc(32, iteration % 251).toString('base64')
		}))
		await fs.writeFile(path.join(dir, 'sender-key-120363012345678901@g.us__628222@s.whatsapp.net.json'), JSON.stringify(record))
		const result = await convertLegacyAuthState(dir)
		const migrated = result.senderKeys[0]?.state
		assert.ok(migrated, 'the state moves')
		assert.equal(migrated.skippedMessageKeys.length, 200)
		assert.equal(migrated.skippedMessageKeys[0].iteration, 50)
		assert.equal(migrated.skippedEvictedThrough, 49)
		assert.deepEqual(migrated.skippedEvictedRanges, [{ from: 0, through: 49 }])
		const entry = result.report.find((item) => item.component === 'sender-key/120363012345678901@g.us')
		assert.match(entry?.detail ?? '', /50 oldest skipped keys/, 'the report names the dropped count')
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})
