// fix2483 (HB-975 addendum 125): a lawful target
// load/save answer Promise carrying a definitive
// field on the Promise object itself was still
// counted as landed — the summary reported the
// pre-key migrated over an answer the port declared
// failed. Target answer carriers now refuse: loads
// as bad-targets (emptiness unproven), saves as
// apply-failed. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MemoryCredsStore } from '../dist/esm/kernel/session/index.js'
import { applyMigration } from '../dist/esm/migration/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const definitiveFields = [
	['error', 'target unavailable'],
	['errors', [{ message: 'target unavailable' }]],
	['acknowledged', false]
]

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
		lidMappings: [],
		report: []
	}
}

// Wrap one target method so its lawful answer rides a
// definitive-carrying Promise.
const armDefinitive = (store, method, field, value) => {
	const inner = store[method].bind(store)
	store[method] = (...args) => {
		const answer = Promise.resolve().then(() => inner(...args))
		answer[field] = value
		return answer
	}
}

const freshTargets = () => ({ credsStore: new MemoryCredsStore(), signalStore: new InMemorySignalStore() })

for (const [field, value] of definitiveFields) {
	test(`fix2483: creds save answer Promise with a definitive ${field} field refuses apply-failed`, async () => {
		const targets = freshTargets()
		armDefinitive(targets.credsStore, 'save', field, value)
		await assert.rejects(
			applyMigration(await genuineResult(), targets),
			(err) => err && err.code === 'migration/apply-failed'
		)
	})

	test(`fix2483: pre-key save answer Promise with a definitive ${field} field refuses apply-failed`, async () => {
		const targets = freshTargets()
		armDefinitive(targets.signalStore, 'savePreKey', field, value)
		await assert.rejects(
			applyMigration(await genuineResult(), targets),
			(err) => err && err.code === 'migration/apply-failed'
		)
	})

	test(`fix2483: creds load answer Promise with a definitive ${field} field refuses bad-targets before any save`, async () => {
		const targets = freshTargets()
		let saves = 0
		const innerSave = targets.credsStore.save.bind(targets.credsStore)
		targets.credsStore.save = async (creds) => {
			saves += 1
			return innerSave(creds)
		}
		armDefinitive(targets.credsStore, 'load', field, value)
		await assert.rejects(
			applyMigration(await genuineResult(), targets),
			(err) => err && err.code === 'migration/bad-targets'
		)
		assert.equal(saves, 0)
	})

	test(`fix2483: signal identity load answer Promise with a definitive ${field} field refuses bad-targets`, async () => {
		const targets = freshTargets()
		armDefinitive(targets.signalStore, 'loadIdentity', field, value)
		await assert.rejects(
			applyMigration(await genuineResult(), targets),
			(err) => err && err.code === 'migration/bad-targets'
		)
	})

	test(`fix2483: pre-key enumeration answer Promise with a definitive ${field} field refuses bad-targets`, async () => {
		const targets = freshTargets()
		armDefinitive(targets.signalStore, 'preKeyIds', field, value)
		await assert.rejects(
			applyMigration(await genuineResult(), targets),
			(err) => err && err.code === 'migration/bad-targets'
		)
	})
}

test('fix2483 control: lawful target answers still apply and report the pre-key', async () => {
	const targets = freshTargets()
	const summary = await applyMigration(await genuineResult(), targets)
	assert.equal(summary.preKeys, 1)
})

test('fix2483 contrast: an error-only save ack keeps apply-failed', async () => {
	const targets = freshTargets()
	const inner = targets.signalStore.savePreKey.bind(targets.signalStore)
	targets.signalStore.savePreKey = async (record) => {
		await inner(record)
		return { error: 'target unavailable' }
	}
	await assert.rejects(
		applyMigration(await genuineResult(), targets),
		(err) => err && err.code === 'migration/apply-failed'
	)
})
