// Item 140 (HB-975 add. 78): the converter group-id
// pattern was looser than the provider canonical digit
// form — a leading-zero group id moved under a state key
// no provider lookup can construct. The converter now
// mirrors the provider pattern.

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { convertLegacyAuthState } from '../dist/esm/migration/index.js'

test('item 140: a leading-zero group id rejects per file', async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix326-b4-140-'))
	try {
		const fixtureDir = fileURLToPath(new URL('./fixtures/migration/legacy-auth/', import.meta.url))
		await fs.cp(fixtureDir, dir, { recursive: true })
		const senderFile = await fs.readFile(path.join(fixtureDir, 'sender-key-120363012345678901@g.us__628222@s.whatsapp.net.json'), 'utf8')
		await fs.writeFile(path.join(dir, 'sender-key-00123@g.us__628222@s.whatsapp.net.json'), senderFile)
		const result = await convertLegacyAuthState(dir)
		assert.ok(!result.senderKeys.some((entry) => entry.stateKey.includes('00123')), 'the leading-zero state does not move')
		assert.ok(result.report.some((entry) => entry.status === 'rejected' && entry.detail.includes('group id')))
		assert.ok(
			result.senderKeys.some((entry) => entry.stateKey.includes('120363012345678901@g.us')),
			'the canonical fixture group still moves'
		)
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})
