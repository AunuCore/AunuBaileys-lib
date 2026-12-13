// Fix 3.0.21 regression tests — HB-975 addendum 58: the converter
// reported `moved` for a deeply broken session record and a
// mismatched pre-key pair, and applyMigration then refused the
// WHOLE migration. One corrupt file must be a per-file rejection,
// never a veto over the account.
// Fully offline.

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { MemoryCredsStore } from '../dist/esm/kernel/session/index.js'
import { applyMigration, convertLegacyAuthState } from '../dist/esm/migration/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const FIXTURE_CREDS = new URL('./fixtures/migration/legacy-auth/creds.json', import.meta.url)
const b64 = (bytes) => Buffer.from(bytes).toString('base64')

const genuine = new EngineSignalProvider(new InMemorySignalStore())
const genuineIdentity = await genuine.identityKeyPair()
const genuineBundle = await genuine.ownPreKeyBundle({ oneTimeCount: 2 })
const genuineNoise = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()

const writeCreds = async (dir) => {
	const creds = JSON.parse(await fs.readFile(FIXTURE_CREDS, 'utf8'))
	creds.signedIdentityKey = { public: b64(genuineIdentity.publicKey.slice(1)), private: b64(genuineIdentity.privateKey) }
	creds.noiseKey = { public: b64(genuineNoise.publicKey.slice(1)), private: b64(genuineNoise.privateKey) }
	creds.signedPreKey = {
		keyId: genuineBundle.signedPreKey.keyId,
		keyPair: { public: b64(genuineBundle.signedPreKey.keyPair.publicKey.slice(1)), private: b64(genuineBundle.signedPreKey.keyPair.privateKey) },
		signature: b64(genuineBundle.signedPreKey.signature)
	}
	creds.signalIdentities = []
	await fs.writeFile(path.join(dir, 'creds.json'), JSON.stringify(creds))
}

const genuineSessionRecord = async () => {
	const storeA = new InMemorySignalStore()
	const a = new EngineSignalProvider(storeA)
	const b = new EngineSignalProvider(new InMemorySignalStore())
	const bundle = await b.ownPreKeyBundle({ oneTimeCount: 1 })
	await a.processPeerBundle('628222', {
		registrationId: await b.registrationId(),
		identityKey: (await b.identityKeyPair()).publicKey,
		signedPreKey: { keyId: bundle.signedPreKey.keyId, publicKey: bundle.signedPreKey.keyPair.publicKey, signature: bundle.signedPreKey.signature },
		oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
	})
	await a.encryptForPeer('628222', new TextEncoder().encode('seed'))
	return JSON.parse(await storeA.loadSession('628222.1'))
}

const withDir = async (files, run) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix321-convert-deep-'))
	try {
		await writeCreds(dir)
		for (const [name, content] of Object.entries(files)) {
			await fs.writeFile(path.join(dir, name), JSON.stringify(content))
		}

		return await run(dir)
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
}

test('HB-975 add. 58: a session record without indexInfo is rejected per file, the rest migrates', async () => {
	const broken = await genuineSessionRecord()
	for (const entry of Object.values(broken._sessions)) {
		delete entry.indexInfo
	}

	await withDir(
		{
			'session-628222@s_whatsapp_net.json': broken,
			'pre-key-1.json': { keyPair: { public: b64(genuineBundle.preKeys[0].keyPair.publicKey.slice(1)), private: b64(genuineBundle.preKeys[0].keyPair.privateKey) } }
		},
		async (dir) => {
			const result = await convertLegacyAuthState(dir)
			const sessionEntry = result.report.find((entry) => entry.component === 'session/628222.1')
			assert.equal(sessionEntry?.status, 'rejected')
			assert.equal(result.sessions.length, 0)
			assert.equal(result.preKeys.length, 1, 'the healthy pre-key still moves')
			// The whole point: apply no longer refuses the migration.
			const summary = await applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore: new InMemorySignalStore() })
			assert.equal(summary.preKeys, 1)
			assert.equal(summary.sessions, 0)
		}
	)
})

test('HB-975 add. 58: a mismatched pre-key pair is rejected per file, the genuine pair moves', async () => {
	const [first, second] = genuineBundle.preKeys
	await withDir(
		{
			// Public of one pair, private of another: lengths are
			// fine, the pair is not.
			'pre-key-1.json': { keyPair: { public: b64(first.keyPair.publicKey.slice(1)), private: b64(second.keyPair.privateKey) } },
			'pre-key-2.json': { keyPair: { public: b64(second.keyPair.publicKey.slice(1)), private: b64(second.keyPair.privateKey) } }
		},
		async (dir) => {
			const result = await convertLegacyAuthState(dir)
			assert.equal(result.report.find((entry) => entry.component === 'pre-key/1')?.status, 'rejected')
			assert.equal(result.report.find((entry) => entry.component === 'pre-key/2')?.status, 'moved')
			assert.deepEqual(result.preKeys.map((record) => record.keyId), [2])
			const summary = await applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore: new InMemorySignalStore() })
			assert.equal(summary.preKeys, 1)
		}
	)
})

test('HB-975 add. 58 control: a genuine session record still moves and applies', async () => {
	const record = await genuineSessionRecord()
	await withDir({ 'session-628222@s_whatsapp_net.json': record }, async (dir) => {
		const result = await convertLegacyAuthState(dir)
		assert.equal(result.report.find((entry) => entry.component === 'session/628222.1')?.status, 'moved')
		const summary = await applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore: new InMemorySignalStore() })
		assert.equal(summary.sessions, 1)
	})
})
