// fix2551 (HB-975 addendum 131): a lawful target load/save
// answer inside a definitive thenable was still counted as
// landed — the summary reported the pre-key migrated over
// an answer the target declared failed. The answer
// thenable is judged at every adoption level before it is
// adopted: loads refuse bad-targets (emptiness unproven),
// saves refuse apply-failed, the verdicts an error-only
// answer takes. Empty definitive spellings stay lawful.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MemoryCredsStore } from '../dist/esm/kernel/session/index.js'
import { applyMigration } from '../dist/esm/migration/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const DEFINITIVE = [
	['error', 'target unavailable'],
	['errors', [{ message: 'target unavailable' }]],
	['acknowledged', false]
]
const EMPTY = [{ acknowledged: true }, { error: 0 }, { error: '' }, { errors: [] }]

const thenable = (value, fields = {}) => ({
	...fields,
	then(onFulfilled) {
		onFulfilled(value)
	}
})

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
// definitive thenable, itself the fulfilment of the
// answer thenable the target returns.
const armNestedDefinitive = (store, method, field, value) => {
	const inner = store[method].bind(store)
	store[method] = (...args) => thenable(thenable(inner(...args), { [field]: value }))
}

const armNestedLawful = (store, method, fields) => {
	const inner = store[method].bind(store)
	store[method] = (...args) => thenable(thenable(inner(...args), fields))
}

const freshTargets = () => ({ credsStore: new MemoryCredsStore(), signalStore: new InMemorySignalStore() })

for (const [field, value] of DEFINITIVE) {
	test(`fix2551: creds save definitive thenable (${field}) refuses apply-failed`, async () => {
		const targets = freshTargets()
		armNestedDefinitive(targets.credsStore, 'save', field, value)
		await assert.rejects(
			applyMigration(await genuineResult(), targets),
			(err) => err && err.code === 'migration/apply-failed'
		)
	})

	test(`fix2551: pre-key save definitive thenable (${field}) refuses apply-failed and counts nothing`, async () => {
		const targets = freshTargets()
		armNestedDefinitive(targets.signalStore, 'savePreKey', field, value)
		await assert.rejects(
			applyMigration(await genuineResult(), targets),
			(err) => err && err.code === 'migration/apply-failed'
		)
	})

	test(`fix2551: creds load definitive thenable (${field}) refuses bad-targets before any save`, async () => {
		const targets = freshTargets()
		let saves = 0
		const innerSave = targets.credsStore.save.bind(targets.credsStore)
		targets.credsStore.save = async (creds) => {
			saves += 1
			return innerSave(creds)
		}
		armNestedDefinitive(targets.credsStore, 'load', field, value)
		await assert.rejects(
			applyMigration(await genuineResult(), targets),
			(err) => err && err.code === 'migration/bad-targets'
		)
		assert.equal(saves, 0)
	})

	test(`fix2551: signal identity load definitive thenable (${field}) refuses bad-targets`, async () => {
		const targets = freshTargets()
		armNestedDefinitive(targets.signalStore, 'loadIdentity', field, value)
		await assert.rejects(
			applyMigration(await genuineResult(), targets),
			(err) => err && err.code === 'migration/bad-targets'
		)
	})

	test(`fix2551: pre-key enumeration definitive thenable (${field}) refuses bad-targets`, async () => {
		const targets = freshTargets()
		armNestedDefinitive(targets.signalStore, 'preKeyIds', field, value)
		await assert.rejects(
			applyMigration(await genuineResult(), targets),
			(err) => err && err.code === 'migration/bad-targets'
		)
	})
}

test('fix2551 control: lawful target answers still apply and report the pre-key', async () => {
	const targets = freshTargets()
	const summary = await applyMigration(await genuineResult(), targets)
	assert.equal(summary.preKeys, 1)
})

for (const fields of EMPTY) {
	test(`fix2551 control: empty definitive spelling ${JSON.stringify(fields)} on the answer thenable stays lawful`, async () => {
		const targets = freshTargets()
		armNestedLawful(targets.credsStore, 'load', fields)
		armNestedLawful(targets.signalStore, 'savePreKey', fields)
		const summary = await applyMigration(await genuineResult(), targets)
		assert.equal(summary.preKeys, 1)
	})
}

test('fix2551 contrast: a direct definitive thenable save answer keeps apply-failed', async () => {
	const targets = freshTargets()
	const inner = targets.signalStore.savePreKey.bind(targets.signalStore)
	targets.signalStore.savePreKey = (record) => thenable(inner(record), { error: 'target unavailable' })
	await assert.rejects(
		applyMigration(await genuineResult(), targets),
		(err) => err && err.code === 'migration/apply-failed'
	)
})

test('fix2551 contrast: an error-only save ack keeps apply-failed', async () => {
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
