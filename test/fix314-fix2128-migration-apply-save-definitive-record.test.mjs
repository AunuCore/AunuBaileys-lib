// fix2128 (HB-1015 addendum 112): a migration save ack in
// definitive-record form ({ acknowledged: false } or a
// non-empty error field) counted as landed over an empty
// target, and the summary counted the pre-key. It now
// refuses migration/apply-failed, like false/null.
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

for (const [label, ack] of [
	['acknowledged-false', { acknowledged: false }],
	['error-record', { error: 'not written' }],
	['async acknowledged-false', Promise.resolve({ acknowledged: false })]
]) {
	test(`fix2128: a creds save ${label} ack refuses apply-failed`, async () => {
		const result = await genuineResult()
		const credsStore = new MemoryCredsStore()
		credsStore.save = async () => ack
		await assert.rejects(
			applyMigration(result, { credsStore, signalStore: new InMemorySignalStore() }),
			(err) => err.code === 'migration/apply-failed' && err.context?.slot === 'creds' && err.context?.partial === false
		)
	})
}

test('fix2128: a throwing definitive-field getter refuses apply-failed, not raw', async () => {
	const result = await genuineResult()
	const credsStore = new MemoryCredsStore()
	const ack = {}
	Object.defineProperty(ack, 'acknowledged', {
		get() {
			throw new Error('getter boom')
		}
	})
	credsStore.save = async () => ack
	await assert.rejects(
		applyMigration(result, { credsStore, signalStore: new InMemorySignalStore() }),
		(err) => err.code === 'migration/apply-failed'
	)
})

test('fix2128 control: void, acknowledged-true, and empty-error acks apply', async () => {
	for (const ack of [undefined, { acknowledged: true }, { error: '' }]) {
		const result = await genuineResult()
		const credsStore = new MemoryCredsStore()
		const innerSave = credsStore.save.bind(credsStore)
		credsStore.save = async (creds) => {
			await innerSave(creds)
			return ack
		}
		const summary = await applyMigration(result, { credsStore, signalStore: new InMemorySignalStore() })
		assert.equal(summary.preKeys, 1)
	}
})
