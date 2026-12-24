// fix2245 (HB-975 addendum 96): a lawful conversion
// result, targets record, or component array carrying a
// definitive refusal field still applied in full, so a host
// could drop the legacy source over material its owner
// declared failed. Each piece now refuses at the head of
// applyMigration with the same bad-result/bad-targets
// verdict an error-only result already took, before any
// save. Fully offline.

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

const targetsWithSaveCount = () => {
	const credsStore = new MemoryCredsStore()
	let saves = 0
	const innerSave = credsStore.save.bind(credsStore)
	credsStore.save = async (creds) => {
		saves += 1
		return innerSave(creds)
	}
	return {
		targets: { credsStore, signalStore: new InMemorySignalStore() },
		saveCount: () => saves
	}
}

test('fix2245 control: lawful material with empty error spellings still applies', async () => {
	const result = await genuineResult()
	result.error = ''
	result.acknowledged = true
	result.preKeys.error = []
	const { targets, saveCount } = targetsWithSaveCount()
	targets.error = 0
	const summary = await applyMigration(result, targets)
	assert.equal(summary.preKeys, 1)
	assert.equal(saveCount(), 1)
})

test('fix2245: a definitive field on the result record refuses bad-result without saving', async () => {
	for (const extra of [{ error: 'conversion refused' }, { acknowledged: false }]) {
		const result = Object.assign(await genuineResult(), extra)
		const { targets, saveCount } = targetsWithSaveCount()
		await assert.rejects(applyMigration(result, targets), (err) => err && err.code === 'migration/bad-result')
		assert.equal(saveCount(), 0)
	}
})

test('fix2245: a definitive field on the targets record refuses bad-targets without saving', async () => {
	for (const extra of [{ error: 'targets refused' }, { acknowledged: false }]) {
		const result = await genuineResult()
		const { targets, saveCount } = targetsWithSaveCount()
		Object.assign(targets, extra)
		await assert.rejects(applyMigration(result, targets), (err) => err && err.code === 'migration/bad-targets')
		assert.equal(saveCount(), 0)
	}
})

test('fix2245: a definitive field on a component array refuses bad-result without saving', async () => {
	for (const extra of [{ error: 'pre-keys refused' }, { acknowledged: false }]) {
		const result = await genuineResult()
		Object.assign(result.preKeys, extra)
		const { targets, saveCount } = targetsWithSaveCount()
		await assert.rejects(
			applyMigration(result, targets),
			(err) => err && err.code === 'migration/bad-result' && err.context?.field === 'preKeys'
		)
		assert.equal(saveCount(), 0)
	}
})

test('fix2245 contrast: an error-only result already refused bad-result', async () => {
	const { targets, saveCount } = targetsWithSaveCount()
	await assert.rejects(applyMigration({ error: 'conversion refused' }, targets), (err) => err && err.code === 'migration/bad-result')
	assert.equal(saveCount(), 0)
})

test('fix2245: a throwing error getter on the result refuses instead of escaping raw', async () => {
	const result = await genuineResult()
	Object.defineProperty(result, 'error', {
		get() {
			throw new Error('getter boom')
		}
	})
	const { targets, saveCount } = targetsWithSaveCount()
	await assert.rejects(applyMigration(result, targets), (err) => err && err.code === 'migration/bad-result')
	assert.equal(saveCount(), 0)
})
