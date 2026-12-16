// Item 135 (HB-975 add. 74): registrationId 0 passed
// applyMigration pre-validation (creds domain) and then
// refused at the signal store mid-apply, after creds had
// landed. Pre-validation now refuses 0 before any write.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MemoryCredsStore } from '../dist/esm/kernel/session/index.js'
import { applyMigration } from '../dist/esm/migration/index.js'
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

test('item 135: registrationId 0 refuses as bad-result before any write', async () => {
	const result = await genuineResult()
	const credsStore = new MemoryCredsStore()
	await assert.rejects(
		applyMigration({ ...result, creds: { ...result.creds, registrationId: 0 } }, { credsStore, signalStore: new InMemorySignalStore() }),
		(error) => error?.code === 'migration/bad-result'
	)
	assert.equal(await credsStore.load(), undefined, 'creds did not land')

	const okStore = new MemoryCredsStore()
	await applyMigration({ ...result, creds: { ...result.creds, registrationId: 5 } }, { credsStore: okStore, signalStore: new InMemorySignalStore() })
	assert.ok(await okStore.load(), 'a positive registrationId applies')
})
