// fix324-store-migration-low-order.test.mjs — Batch 3.0.24
// regression tests (group F, store/auth/migration):
// - HB-975 add. 67: migration pre-validation refused only
//   the all-zero curve point. A non-zero small-order peer
//   pin or sender signing key passed conversion and apply
//   pre-validation, then the store refused it mid-apply —
//   after creds had landed. Both stages now refuse every
//   small-order point before the first write.
// Fully offline.

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { MemoryCredsStore } from '../dist/esm/kernel/session/index.js'
import { applyMigration, convertLegacyAuthState } from '../dist/esm/migration/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

// 0x05 || u=1 — a non-zero small-order point.
const smallOrderPoint = () => {
	const key = new Uint8Array(33)
	key[0] = 0x05
	key[1] = 0x01
	return key
}

const genuineResult = async () => {
	const donor = new EngineSignalProvider(new InMemorySignalStore())
	const identity = await donor.identityKeyPair()
	const noise = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	const bundle = await donor.ownPreKeyBundle({ oneTimeCount: 1 })
	const signing = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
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
		peerIdentities: [{ identifier: '628222.1', identityKey: signing.publicKey }],
		senderKeys: [
			{
				stateKey: 'peer:120363012345678901@g.us:628222.1',
				state: {
					keyId: 7,
					iteration: 2,
					chainKey: new Uint8Array(32).fill(0xaa),
					signingPublicKey: signing.publicKey,
					skippedMessageKeys: [{ iteration: 1, messageKey: new Uint8Array(32).fill(0xcc) }]
				}
			}
		],
		appStateSyncKeys: [],
		appStateSyncVersions: [],
		lidMappings: [],
		report: []
	}
}

const assertRefusedBeforeWrites = async (result) => {
	const credsStore = new MemoryCredsStore()
	const signalStore = new InMemorySignalStore()
	await assert.rejects(applyMigration(result, { credsStore, signalStore }), (err) => err && err.code === 'migration/bad-result')
	assert.equal(await credsStore.load(), undefined, 'creds must not land before the refusal')
	assert.equal(await signalStore.loadIdentity(), undefined, 'identity must not land before the refusal')
}

test('HB-975 add.67: a small-order peer pin is refused before any write', async () => {
	const result = await genuineResult()
	result.peerIdentities[0].identityKey = smallOrderPoint()
	await assertRefusedBeforeWrites(result)
})

test('HB-975 add.67: a small-order sender signing key is refused before any write', async () => {
	const result = await genuineResult()
	result.senderKeys[0].state.signingPublicKey = smallOrderPoint()
	await assertRefusedBeforeWrites(result)
})

test('HB-975 add.67: control — genuine pins still apply', async () => {
	const result = await genuineResult()
	const summary = await applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore: new InMemorySignalStore() })
	assert.equal(summary.peerIdentities, 1)
	assert.equal(summary.senderKeys, 1)
})

test('HB-975 add.67: the converter rejects a small-order legacy peer pin instead of reporting it moved', async () => {
	const donor = new EngineSignalProvider(new InMemorySignalStore())
	const identity = await donor.identityKeyPair()
	const noise = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	const b64 = (bytes) => Buffer.from(bytes).toString('base64')
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix324-store-'))
	try {
		await fs.writeFile(
			path.join(dir, 'creds.json'),
			JSON.stringify({
				registered: true,
				signedIdentityKey: { public: b64(identity.publicKey.slice(1)), private: b64(identity.privateKey) },
				noiseKey: { public: b64(noise.publicKey.slice(1)), private: b64(noise.privateKey) },
				registrationId: 1234,
				me: { id: '628111@s.whatsapp.net' },
				advSecretKey: b64(Uint8Array.from({ length: 32 }, (_, i) => (7 + i * 7) & 0xff)),
				signalIdentities: [
					{ identifier: { name: '628222', deviceId: 1 }, identityKey: { type: 'Buffer', data: [...smallOrderPoint()] } }
				]
			})
		)
		const result = await convertLegacyAuthState(dir)
		assert.deepEqual(result.peerIdentities, [], 'the small-order pin must not be reported moved')
		const entry = result.report.find((item) => item.component === 'creds/signal-identities' && item.status === 'rejected')
		assert.ok(entry, `expected a rejected creds/signal-identities report entry, got ${JSON.stringify(result.report)}`)
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})
