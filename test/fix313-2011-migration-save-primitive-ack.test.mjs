// fix2011 (HB-1015 addendum 94): a primitive/array applySave
// ack counted as landed over an empty target. It now refuses
// migration/apply-failed like false/null; void/object acks
// stay lawful. Fully offline.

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
			keyPair: {
				publicKey: bundle.signedPreKey.keyPair.publicKey.slice(1),
				privateKey: bundle.signedPreKey.keyPair.privateKey
			},
			signature: bundle.signedPreKey.signature
		},
		sessions: [],
		peerIdentities: [],
		senderKeys: [],
		appStateSyncKeys: [],
		appStateSyncVersions: [],
		lidMappings: [{ pnJid: '628111@s.whatsapp.net', lidJid: '6212345@lid' }],
		report: []
	}
}

for (const ack of [0, '', 'ERR', true, Number.NaN, []]) {
	test(`fix2011: a creds save ack of ${String(ack)} refuses apply-failed`, async () => {
		const result = await genuineResult()
		const credsStore = new MemoryCredsStore()
		credsStore.save = async () => ack
		await assert.rejects(
			applyMigration(result, { credsStore, signalStore: new InMemorySignalStore() }),
			(err) => err.code === 'migration/apply-failed' && err.context?.slot === 'creds' && err.context?.partial === false
		)
	})
}

test('fix2011 control: void and object acks apply cleanly', async () => {
	const result = await genuineResult()
	const summary = await applyMigration(result, {
		credsStore: new MemoryCredsStore(),
		signalStore: new InMemorySignalStore()
	})
	assert.equal(summary.preKeys, 1)
})
