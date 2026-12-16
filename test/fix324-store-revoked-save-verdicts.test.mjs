// fix324-store-revoked-save-verdicts.test.mjs — Batch 3.0.24
// regression tests (group F, store/auth/migration):
// - HB-1004 add. 239: typeof === 'function' verdicts accepted
//   revoked callables. applyMigration accepted a revoked
//   savePreKey/linkIdentity and threw raw mid-apply after
//   earlier writes had landed; MongoKeyValueStore bound a
//   revoked find and threw raw on the first list(). The
//   verdicts now probe liveness before any write/bind.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MemoryCredsStore } from '../dist/esm/kernel/session/index.js'
import { applyMigration } from '../dist/esm/migration/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { MongoKeyValueStore } from '../dist/esm/store/index.js'

const revokedFunction = () => {
	const { proxy, revoke } = Proxy.revocable(() => undefined, {})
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
const throwsWithCode = (fn, code) => {
	assert.throws(fn, (err) => {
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
		lidMappings: [{ pnJid: '628111@s.whatsapp.net', lidJid: '6212345@lid' }],
		report: []
	}
}

test('HB-1004 add.239: a revoked savePreKey refuses as bad-targets before any write', async () => {
	const result = await genuineResult()
	const credsStore = new MemoryCredsStore()
	const signalStore = new InMemorySignalStore()
	signalStore.savePreKey = revokedFunction()
	await rejectsWithCode(applyMigration(result, { credsStore, signalStore }), 'migration/bad-targets')
	assert.equal(await credsStore.load(), undefined, 'creds must not land before the refusal')
	assert.equal(await signalStore.loadIdentity(), undefined, 'identity must not land before the refusal')
})

test('HB-1004 add.239: a revoked linkIdentity refuses as bad-targets before any write', async () => {
	const result = await genuineResult()
	const credsStore = new MemoryCredsStore()
	const identityMap = { link: revokedFunction() }
	await rejectsWithCode(
		applyMigration(result, { credsStore, signalStore: new InMemorySignalStore(), identityMap }),
		'migration/bad-targets'
	)
	assert.equal(await credsStore.load(), undefined, 'creds must not land before the refusal')
})

test('HB-1004 add.239: a live Proxy wrapping a save method still applies', async () => {
	const result = await genuineResult()
	const signalStore = new InMemorySignalStore()
	const realSave = signalStore.savePreKey.bind(signalStore)
	signalStore.savePreKey = new Proxy(realSave, {})
	const summary = await applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore })
	assert.equal(summary.preKeys, 1)
})

test('HB-1004 add.239: a revoked Mongo find refuses at construction', () => {
	const collection = {
		findOne: async () => null,
		updateOne: async () => ({ acknowledged: true, matchedCount: 1, upsertedCount: 0 }),
		deleteOne: async () => ({ acknowledged: true, deletedCount: 1 }),
		find: revokedFunction()
	}
	throwsWithCode(() => new MongoKeyValueStore(collection), 'config/invalid-mongo-collection')
})

test('HB-1004 add.239: control — a healthy Mongo collection constructs and lists', async () => {
	const collection = {
		findOne: async () => null,
		updateOne: async () => ({ acknowledged: true, matchedCount: 1, upsertedCount: 0 }),
		deleteOne: async () => ({ acknowledged: true, deletedCount: 1 }),
		find: () => ({ toArray: async () => [{ _id: 'a1' }] })
	}
	const store = new MongoKeyValueStore(collection)
	assert.deepEqual(await store.list('a'), ['a1'])
})
