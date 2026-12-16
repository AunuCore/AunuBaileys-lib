// Item 138 (HB-975 add. 77): the canonical facet of
// add. 71 never reached pre-keys/signed pre-keys — an
// alias public key proved as a pair (the engine masks
// bit 255) and refused mid-apply. Both converter sites
// and both pre-validation sites now bind the domain.

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { MemoryCredsStore } from '../dist/esm/kernel/session/index.js'
import { applyMigration, convertLegacyAuthState } from '../dist/esm/migration/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const genuineResult = async () => {
	const donor = new EngineSignalProvider(new InMemorySignalStore())
	const identity = await donor.identityKeyPair()
	const noise = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	const bundle = await donor.ownPreKeyBundle({ oneTimeCount: 1 })
	return {
		creds: {
			identityKey: { publicKey: identity.publicKey.slice(1), privateKey: identity.privateKey },
			noiseKey: { publicKey: noise.publicKey.slice(1), privateKey: noise.privateKey },
			registrationId: 1234
		},
		preKeys: bundle.preKeys.map((record) => ({
			keyId: record.keyId,
			keyPair: { publicKey: record.keyPair.publicKey.slice(1), privateKey: record.keyPair.privateKey }
		})),
		signedPreKey: {
			keyId: bundle.signedPreKey.keyId,
			keyPair: { publicKey: bundle.signedPreKey.keyPair.publicKey.slice(1), privateKey: bundle.signedPreKey.keyPair.privateKey },
			signature: bundle.signedPreKey.signature
		},
		sessions: [],
		peerIdentities: [],
		senderKeys: [],
		appStateSyncKeys: [],
		appStateSyncVersions: [],
		lidMappings: [],
		report: []
	}
}

const aliasOf = (public32) => {
	const alias = new Uint8Array(public32)
	alias[31] |= 0x80
	return alias
}

const prefixed = (public32) => new Uint8Array([0x05, ...public32])

test('item 138: an alias pre-key refuses as bad-result before any write', async () => {
	const result = await genuineResult()
	const aliasPreKey = {
		keyId: 7,
		keyPair: { publicKey: aliasOf(result.preKeys[0].keyPair.publicKey), privateKey: result.preKeys[0].keyPair.privateKey }
	}
	const credsStore = new MemoryCredsStore()
	await assert.rejects(
		applyMigration({ ...result, preKeys: [aliasPreKey] }, { credsStore, signalStore: new InMemorySignalStore() }),
		(error) => error?.code === 'migration/bad-result'
	)
	assert.equal(await credsStore.load(), undefined, 'nothing was written')

	const okStore = new MemoryCredsStore()
	await applyMigration(result, { credsStore: okStore, signalStore: new InMemorySignalStore() })
	assert.ok(await okStore.load(), 'the canonical pre-key applies')
})

test('item 138: the converter rejects an alias pre-key file per file', async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix326-b4-138-'))
	try {
		const fixtureDir = fileURLToPath(new URL('./fixtures/migration/legacy-auth/', import.meta.url))
		await fs.cp(fixtureDir, dir, { recursive: true })
		const preKey = JSON.parse(await fs.readFile(path.join(dir, 'pre-key-1.json'), 'utf8'))
		const publicBytes = Buffer.from(preKey.keyPair.public, 'base64')
		publicBytes[31] |= 0x80
		preKey.keyPair.public = publicBytes.toString('base64')
		await fs.writeFile(path.join(dir, 'pre-key-1.json'), JSON.stringify(preKey))
		const result = await convertLegacyAuthState(dir)
		assert.ok(!result.preKeys.some((entry) => entry.keyId === 1), 'the alias pre-key does not move')
		assert.ok(result.report.some((entry) => entry.component === 'pre-key/1' && entry.status === 'rejected'))
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})
