// fix324-store-migration-shape-probes.test.mjs — Batch 3.0.24
// regression tests (group F, store/auth/migration):
// - HB-1004 add. 238: applyMigration's shape probes ran a
//   bare Array.isArray / instanceof on host values — a
//   revoked result.creds, creds.identityKey, or pre-key
//   publicKey threw a raw TypeError instead of bad-result.
// - HB-1004 add. 260: collectionOf judged a collection by
//   raw length comparisons — a Proxy array answering length
//   'x' made both comparisons false and the collection
//   migrated as silently empty under a success summary.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MemoryCredsStore } from '../dist/esm/kernel/session/index.js'
import { applyMigration } from '../dist/esm/migration/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const revoked = (target) => {
	const { proxy, revoke } = Proxy.revocable(target, {})
	revoke()
	return proxy
}

const rejectsWithCode = async (promise, code) => {
	await assert.rejects(promise, (err) => {
		assert.ok(!(err instanceof TypeError), `expected a structured error, got raw TypeError: ${err.message}`)
		assert.equal(err.code, code)
		return true
	})
}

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

const apply = (result) => applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore: new InMemorySignalStore() })

test('HB-1004 add.238: a revoked result.creds takes migration/bad-result', async () => {
	const result = await genuineResult()
	result.creds = revoked({})
	await rejectsWithCode(apply(result), 'migration/bad-result')
})

test('HB-1004 add.238: a revoked creds.identityKey takes migration/bad-result', async () => {
	const result = await genuineResult()
	result.creds = { ...result.creds, identityKey: revoked({}) }
	await rejectsWithCode(apply(result), 'migration/bad-result')
})

test('HB-1004 add.238: a revoked pre-key publicKey takes migration/bad-result', async () => {
	const result = await genuineResult()
	result.preKeys[0].keyPair.publicKey = revoked(new Uint8Array(32))
	await rejectsWithCode(apply(result), 'migration/bad-result')
})

test('HB-1004 add.238: a revoked preKeys collection takes migration/bad-result', async () => {
	const result = await genuineResult()
	result.preKeys = revoked([])
	await rejectsWithCode(apply(result), 'migration/bad-result')
})

test('HB-1004 add.260: a collection length answering a string takes migration/bad-result, not a silent empty migration', async () => {
	const result = await genuineResult()
	const lying = new Proxy(result.preKeys, {
		get(target, property, receiver) {
			if (property === 'length') return 'x'
			return Reflect.get(target, property, receiver)
		}
	})
	result.preKeys = lying
	const credsStore = new MemoryCredsStore()
	await rejectsWithCode(applyMigration(result, { credsStore, signalStore: new InMemorySignalStore() }), 'migration/bad-result')
	assert.equal(await credsStore.load(), undefined, 'no write may land before the refusal')
})

test('HB-1004 add.260: a collection length answering a fraction takes migration/bad-result', async () => {
	const result = await genuineResult()
	result.sessions = new Proxy([], {
		get(target, property, receiver) {
			if (property === 'length') return 1.5
			return Reflect.get(target, property, receiver)
		}
	})
	await rejectsWithCode(apply(result), 'migration/bad-result')
})

test('HB-1004 add.238/260: control — the genuine result still applies cleanly', async () => {
	const result = await genuineResult()
	const summary = await apply(result)
	assert.equal(summary.preKeys, 1)
})
