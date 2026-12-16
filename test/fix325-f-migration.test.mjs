// fix325-f-migration.test.mjs — Batch 3.0.25 regression
// tests (group F, store/auth/migration):
// - HB-1015 add. 31: duplicate JSON keys in migration
//   source files resolved last-wins in silence (identity
//   substitution); the file parse and the sender-key
//   envelope payload now take the duplicate-key scan.
// - HB-676 add. 133: applyMigration passed store
//   KernelErrors through raw — no slot, no partial flag —
//   hiding that creds had already landed.
// Fully offline.

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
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

test('HB-676 add.133: a store KernelError wraps with slot/partial and keeps its code as the cause', async () => {
	const result = await genuineResult()
	const credsStore = new MemoryCredsStore()
	const signalStore = new InMemorySignalStore()
	signalStore.saveIdentity = async () => {
		throw new KernelError('session/backend-failed', 'backend down')
	}
	await assert.rejects(applyMigration(result, { credsStore, signalStore }), (err) => {
		assert.equal(err.code, 'migration/apply-failed')
		assert.equal(err.context?.slot, 'identity')
		assert.equal(err.context?.partial, true, 'creds already landed — the host must be told')
		assert.equal(err.context?.causeCode, 'session/backend-failed')
		return true
	})
	assert.ok(await credsStore.load(), 'creds landed before the identity failure')

	// A KernelError on the FIRST save reports partial:false.
	const credsStore2 = new MemoryCredsStore()
	credsStore2.save = async () => {
		throw new KernelError('auth-state/backend-failed', 'disk full')
	}
	await assert.rejects(applyMigration(result, { credsStore: credsStore2, signalStore: new InMemorySignalStore() }), (err) => {
		assert.equal(err.code, 'migration/apply-failed')
		assert.equal(err.context?.slot, 'creds')
		assert.equal(err.context?.partial, false)
		assert.equal(err.context?.causeCode, 'auth-state/backend-failed')
		return true
	})
})

test('HB-1015 add.31: a duplicate JSON key in legacy creds refuses instead of substituting the identity', async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix325-f-migration-'))
	try {
		const fixture = JSON.parse(await fs.readFile(new URL('./fixtures/migration/legacy-auth/creds.json', import.meta.url), 'utf8'))
		const identity = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
		const noise = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
		const bundle = await new EngineSignalProvider(new InMemorySignalStore()).ownPreKeyBundle({ oneTimeCount: 1 })
		fixture.signedIdentityKey = {
			public: { type: 'Buffer', data: [...identity.publicKey.slice(1)] },
			private: { type: 'Buffer', data: [...identity.privateKey] }
		}
		fixture.noiseKey = {
			public: { type: 'Buffer', data: [...noise.publicKey.slice(1)] },
			private: { type: 'Buffer', data: [...noise.privateKey] }
		}
		fixture.signedPreKey = {
			keyId: bundle.signedPreKey.keyId,
			keyPair: {
				public: { type: 'Buffer', data: [...bundle.signedPreKey.keyPair.publicKey.slice(1)] },
				private: { type: 'Buffer', data: [...bundle.signedPreKey.keyPair.privateKey] }
			},
			signature: { type: 'Buffer', data: [...bundle.signedPreKey.signature] }
		}
		const honestText = JSON.stringify(fixture)
		// Inject a second signedIdentityKey naming the noise
		// pair: a plain parse resolves it last-wins and
		// migrates the wrong identity in silence.
		const duplicateText = `{"signedIdentityKey":${JSON.stringify(fixture.noiseKey)},${honestText.slice(1)}`
		await fs.writeFile(path.join(dir, 'creds.json'), duplicateText)
		await assert.rejects(convertLegacyAuthState(dir), (err) => {
			assert.match(err.message, /duplicate JSON key/, `expected a duplicate-key refusal, got: ${err.message}`)
			return true
		})

		await fs.writeFile(path.join(dir, 'creds.json'), honestText)
		const result = await convertLegacyAuthState(dir)
		assert.deepEqual([...result.creds.identityKey.publicKey], [...identity.publicKey.slice(1)], 'the honest file converts with its own identity')
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})
