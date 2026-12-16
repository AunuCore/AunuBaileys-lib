// Item 137 (HB-975 add. 76): own sender-key detection
// compared only me.id, so an own LID-era chain filed
// under a peer slot the provider never reads for own
// sends. me.lid and the converted mapping counterparts
// now name the own slot too.

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { convertLegacyAuthState } from '../dist/esm/migration/index.js'

test('item 137: an own chain filed under the LID alias lands in the own slot', async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix326-b4-137-'))
	try {
		const fixtureDir = fileURLToPath(new URL('./fixtures/migration/legacy-auth/', import.meta.url))
		await fs.cp(fixtureDir, dir, { recursive: true })
		const creds = JSON.parse(await fs.readFile(path.join(dir, 'creds.json'), 'utf8'))
		creds.me = { id: '628111@s.whatsapp.net', lid: '123456789@lid', name: 'Migration Fixture' }
		await fs.writeFile(path.join(dir, 'creds.json'), JSON.stringify(creds))
		const senderFile = await fs.readFile(path.join(fixtureDir, 'sender-key-120363012345678901@g.us__628222@s.whatsapp.net.json'), 'utf8')
		await fs.writeFile(path.join(dir, 'sender-key-120363000000000000@g.us__123456789.1@lid.json'), senderFile)
		const result = await convertLegacyAuthState(dir)
		const own = result.senderKeys.find((entry) => entry.stateKey === 'own:120363000000000000@g.us')
		assert.ok(own, `the LID-era own chain lands in the own slot (keys: ${result.senderKeys.map((entry) => entry.stateKey).join(', ')})`)
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

test('item 137: a mapping counterpart of me.id also names the own slot', async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix326-b4-137b-'))
	try {
		const fixtureDir = fileURLToPath(new URL('./fixtures/migration/legacy-auth/', import.meta.url))
		await fs.cp(fixtureDir, dir, { recursive: true })
		const senderFile = await fs.readFile(path.join(fixtureDir, 'sender-key-120363012345678901@g.us__628222@s.whatsapp.net.json'), 'utf8')
		// The fixture lid-mapping pairs 628111 (me.id) with
		// 99887766554433@lid; a chain under that LID is ours.
		await fs.writeFile(path.join(dir, 'sender-key-120363000000000000@g.us__99887766554433@lid.json'), senderFile)
		const result = await convertLegacyAuthState(dir)
		assert.ok(
			result.senderKeys.some((entry) => entry.stateKey === 'own:120363000000000000@g.us'),
			`the mapping counterpart lands in the own slot (keys: ${result.senderKeys.map((entry) => entry.stateKey).join(', ')})`
		)
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})
