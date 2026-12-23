// fix1871 (HB-1015 addendum 57): applyMigration's applySave
// discarded the target store's ack — a store answering
// false/null for every save resolved a full summary over an
// empty target, and the host could discard the legacy
// source. A false/null ack now refuses migration/apply-
// failed naming the slot; void acks stay lawful.
// Fully offline.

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

for (const ack of [false, null]) {
	test(`fix1871: a creds save ack of ${String(ack)} refuses apply-failed at the creds slot`, async () => {
		const result = await genuineResult()
		const credsStore = new MemoryCredsStore()
		credsStore.save = async () => ack
		await assert.rejects(
			applyMigration(result, { credsStore, signalStore: new InMemorySignalStore() }),
			(err) => {
				assert.equal(err.code, 'migration/apply-failed')
				assert.equal(err.context?.slot, 'creds')
				assert.equal(err.context?.partial, false)
				return true
			}
		)
	})

	test(`fix1871: a pre-key save ack of ${String(ack)} refuses apply-failed, partial`, async () => {
		const result = await genuineResult()
		const signalStore = new InMemorySignalStore()
		signalStore.savePreKey = async () => ack
		await assert.rejects(
			applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore }),
			(err) => {
				assert.equal(err.code, 'migration/apply-failed')
				assert.equal(err.context?.slot, 'pre-key')
				assert.equal(err.context?.partial, true, 'earlier saves landed')
				return true
			}
		)
	})
}

test('fix1871 control: void acks apply cleanly', async () => {
	const result = await genuineResult()
	const summary = await applyMigration(result, {
		credsStore: new MemoryCredsStore(),
		signalStore: new InMemorySignalStore()
	})
	assert.equal(summary.preKeys, 1)
})
