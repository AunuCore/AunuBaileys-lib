// Fix 3.0.21 regression tests — HB-975 addendum 60: applyMigration
// merged silently into a non-empty target store. A second
// migration overwrote creds and identity while the first account's
// pre-keys, sessions, pins and sender-key states survived under
// the new identity. The target must be proven empty before the
// first write.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MemoryCredsStore } from '../dist/esm/kernel/session/index.js'
import { applyMigration } from '../dist/esm/migration/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const hasCode = (code) => (err) => err && err.code === code

const migrationResult = async (preKeyId) => {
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
		preKeys: [
			{
				keyId: preKeyId,
				keyPair: { publicKey: bundle.preKeys[0].keyPair.publicKey.slice(1), privateKey: bundle.preKeys[0].keyPair.privateKey }
			}
		],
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

test('HB-975 add. 60: a second migration into the same store is refused, the first account survives intact', async () => {
	const credsStore = new MemoryCredsStore()
	const signalStore = new InMemorySignalStore()
	const first = await migrationResult(9)
	await applyMigration(first, { credsStore, signalStore })
	const firstIdentity = await signalStore.loadIdentity()
	assert.ok(await signalStore.loadPreKey(9))

	const second = await migrationResult(3)
	await assert.rejects(applyMigration(second, { credsStore, signalStore }), hasCode('migration/bad-targets'))

	// Nothing of the second account landed; the first is untouched.
	assert.deepEqual((await signalStore.loadIdentity()).publicKey, firstIdentity.publicKey)
	assert.ok(await signalStore.loadPreKey(9), 'the first migration pre-key is still there')
	assert.equal(await signalStore.loadPreKey(3), undefined, 'no second-migration record landed')
})

test('HB-975 add. 60: a target holding only signal state (no creds) is still refused', async () => {
	const signalStore = new InMemorySignalStore()
	const donor = new EngineSignalProvider(new InMemorySignalStore())
	await signalStore.saveIdentity(await donor.identityKeyPair())
	await assert.rejects(
		applyMigration(await migrationResult(1), { credsStore: new MemoryCredsStore(), signalStore }),
		hasCode('migration/bad-targets')
	)
})

test('HB-975 add. 60: a target holding only creds is still refused', async () => {
	const credsStore = new MemoryCredsStore()
	const result = await migrationResult(1)
	await credsStore.save(result.creds)
	await assert.rejects(
		applyMigration(result, { credsStore, signalStore: new InMemorySignalStore() }),
		hasCode('migration/bad-targets')
	)
})

test('HB-975 add. 60 control: a fresh target applies', async () => {
	const summary = await applyMigration(await migrationResult(9), {
		credsStore: new MemoryCredsStore(),
		signalStore: new InMemorySignalStore()
	})
	assert.equal(summary.preKeys, 1)
	assert.equal(summary.signedPreKey, true)
})
