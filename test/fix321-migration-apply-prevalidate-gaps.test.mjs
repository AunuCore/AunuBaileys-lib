// Fix 3.0.21 regression tests — HB-975 addendum 59: three records
// passed conversion and apply pre-validation, then were refused by
// the store mid-apply, after creds and identity had already
// landed: a signed pre-key with a garbage signature, an all-zero
// peer pin, and an all-zero sender signing key. Pre-validation
// must catch everything the store refuses, before the first write.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MemoryCredsStore } from '../dist/esm/kernel/session/index.js'
import { applyMigration } from '../dist/esm/migration/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const hasCode = (code) => (err) => err && err.code === code

const zeroPoint = () => {
	const key = new Uint8Array(33)
	key[0] = 0x05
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
	await assert.rejects(applyMigration(result, { credsStore, signalStore }), hasCode('migration/bad-result'))
	assert.equal(await credsStore.load(), undefined, 'creds must not land before the refusal')
	assert.equal(await signalStore.loadIdentity(), undefined, 'identity must not land before the refusal')
	assert.equal(await signalStore.loadSignedPreKey(), undefined)
	assert.deepEqual(await signalStore.preKeyIds(), [])
}

test('HB-975 add. 59: a garbage signed-pre-key signature is refused before any write', async () => {
	const result = await genuineResult()
	result.signedPreKey.signature = new Uint8Array(64).fill(0x5a)
	await assertRefusedBeforeWrites(result)
})

test('HB-975 add. 59: a signed pre-key signed by another identity is refused before any write', async () => {
	const result = await genuineResult()
	const other = new EngineSignalProvider(new InMemorySignalStore())
	const otherBundle = await other.ownPreKeyBundle({ oneTimeCount: 0 })
	result.signedPreKey = {
		keyId: otherBundle.signedPreKey.keyId,
		keyPair: { publicKey: otherBundle.signedPreKey.keyPair.publicKey.slice(1), privateKey: otherBundle.signedPreKey.keyPair.privateKey },
		signature: otherBundle.signedPreKey.signature
	}
	await assertRefusedBeforeWrites(result)
})

test('HB-975 add. 59: an all-zero peer pin is refused before any write', async () => {
	const result = await genuineResult()
	result.peerIdentities = [{ identifier: '628222.1', identityKey: zeroPoint() }]
	await assertRefusedBeforeWrites(result)
})

test('HB-975 add. 59: an all-zero sender signing key is refused before any write', async () => {
	const result = await genuineResult()
	result.senderKeys[0].state.signingPublicKey = zeroPoint()
	await assertRefusedBeforeWrites(result)
})

test('HB-975 add. 59 control: the genuine result applies whole', async () => {
	const result = await genuineResult()
	const summary = await applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore: new InMemorySignalStore() })
	assert.equal(summary.signedPreKey, true)
	assert.equal(summary.peerIdentities, 1)
	assert.equal(summary.senderKeys, 1)
})
