// Fix 3.0.21 regression tests — HB-975 addendum 61: the converter
// never proved the sender-key signing pair. A legacy file with
// signing public A and private B was reported `moved`, and
// applyMigration refused the whole migration over it.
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
const GROUP = '120363012345678901@g.us'
const b64 = (bytes) => Buffer.from(bytes).toString('base64')

const genuine = new EngineSignalProvider(new InMemorySignalStore())
const genuineIdentity = await genuine.identityKeyPair()
const genuineBundle = await genuine.ownPreKeyBundle({ oneTimeCount: 1 })
const genuineNoise = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
const signingA = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
const signingB = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()

const senderKeyFile = (signingPublic, signingPrivate) => ({
	_senderKeyStates: [
		{
			senderKeyId: 777,
			senderChainKey: { iteration: 3, seed: b64(new Uint8Array(32).fill(0xaa)) },
			senderSigningKey: { public: b64(signingPublic), ...(signingPrivate ? { private: b64(signingPrivate) } : {}) },
			senderMessageKeys: [{ iteration: 1, seed: b64(new Uint8Array(32).fill(0xcc)) }]
		}
	]
})

const withDir = async (files, run) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix321-sender-pair-'))
	try {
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
		for (const [name, content] of Object.entries(files)) {
			await fs.writeFile(path.join(dir, name), JSON.stringify(content))
		}

		return await run(dir)
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
}

test('HB-975 add. 61: a mismatched signing pair is rejected per file, the migration applies', async () => {
	await withDir(
		{
			[`sender-key-${GROUP}__628222@s.whatsapp.net.json`]: senderKeyFile(signingA.publicKey, signingB.privateKey),
			'pre-key-1.json': { keyPair: { public: b64(genuineBundle.preKeys[0].keyPair.publicKey.slice(1)), private: b64(genuineBundle.preKeys[0].keyPair.privateKey) } }
		},
		async (dir) => {
			const result = await convertLegacyAuthState(dir)
			assert.equal(result.senderKeys.length, 0)
			assert.equal(result.report.find((entry) => entry.component === `sender-key/${GROUP}`)?.status, 'rejected')
			const summary = await applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore: new InMemorySignalStore() })
			assert.equal(summary.senderKeys, 0)
			assert.equal(summary.preKeys, 1, 'the rest of the account still migrates')
		}
	)
})

test('HB-975 add. 61 control: a genuine signing pair moves and applies; a receive-only state moves', async () => {
	await withDir(
		{
			[`sender-key-${GROUP}__628222@s.whatsapp.net.json`]: senderKeyFile(signingA.publicKey, signingA.privateKey),
			[`sender-key-${GROUP}__628333@s.whatsapp.net.json`]: senderKeyFile(signingB.publicKey, undefined)
		},
		async (dir) => {
			const result = await convertLegacyAuthState(dir)
			assert.equal(result.senderKeys.length, 2)
			const summary = await applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore: new InMemorySignalStore() })
			assert.equal(summary.senderKeys, 2)
		}
	)
})

test('HB-975 add. 61: an all-zero signing public key is rejected per file', async () => {
	const zeroPoint = new Uint8Array(33)
	zeroPoint[0] = 0x05
	await withDir({ [`sender-key-${GROUP}__628222@s.whatsapp.net.json`]: senderKeyFile(zeroPoint, undefined) }, async (dir) => {
		const result = await convertLegacyAuthState(dir)
		assert.equal(result.senderKeys.length, 0)
		assert.equal(result.report.find((entry) => entry.component === `sender-key/${GROUP}`)?.status, 'rejected')
	})
})
