// fix324-store-malformed-shape.test.mjs — Batch 3.0.24
// regression tests (group F, store/auth/migration):
// - HB-676 add. 107: malformed non-boolean/non-number shapes
//   were treated as valid — iterator steps with done: 1
//   walked past (entries silently dropped), Mongo acks with
//   acknowledged: 0 / matchedCount: '1' / acknowledged:
//   'no' resolved as landed, and a legacy creds file with
//   registered: "false" migrated as registered.
// - HB-676 add. 112: the same class at the Redis scan walk,
//   the SQL get row walk, the migration skipped-key walk,
//   and the Redis DEL ack (1.5 / 2 resolved as landed).
// Fully offline.

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { MemoryCredsStore } from '../dist/esm/kernel/session/index.js'
import { applyMigration, convertLegacyAuthState } from '../dist/esm/migration/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { MongoKeyValueStore, RedisKeyValueStore, SqlKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/index.js'

const rejectsWithCode = async (promise, code) => {
	await assert.rejects(promise, (err) => {
		assert.ok(!(err instanceof TypeError), `expected a structured error, got raw TypeError: ${err.message}`)
		assert.equal(err.code, code)
		return true
	})
}

// An iterable whose first step carries done: 1 — a truthy
// non-boolean the contract never produces.
const doneOneIterable = (firstValue) => ({
	[Symbol.iterator]() {
		let step = 0
		return {
			next() {
				step += 1
				if (step === 1) return { done: 1, value: firstValue }
				return { done: true, value: undefined }
			}
		}
	}
})

test('HB-676 add.107: a backend list step with done: 1 refuses as corrupt-record', async () => {
	const backend = {
		get: async () => undefined,
		set: async () => undefined,
		delete: async () => undefined,
		list: () => doneOneIterable('default:creds')
	}
	const auth = makeAuthStateFromStore(backend)
	await rejectsWithCode(auth.clearAll(), 'auth-state/corrupt-record')
})

test('HB-676 add.112: a SQL get row step with done: 1 refuses as corrupt-record', async () => {
	const client = { execute: async () => undefined, query: async () => doneOneIterable({ k: 'k', v: 'x' }) }
	const store = new SqlKeyValueStore(client, 'sqlite')
	await rejectsWithCode(store.get('k'), 'auth-state/corrupt-record')
})

test('HB-676 add.107: a SQL list row step with done: 1 refuses as corrupt-record', async () => {
	const client = { execute: async () => undefined, query: async () => doneOneIterable({ k: 'a1' }) }
	const store = new SqlKeyValueStore(client, 'sqlite')
	await rejectsWithCode(store.list('a'), 'auth-state/corrupt-record')
})

const mongoCollection = (overrides = {}) => ({
	findOne: async () => null,
	updateOne: async () => ({ acknowledged: true, matchedCount: 1, upsertedCount: 0 }),
	deleteOne: async () => ({ acknowledged: true, deletedCount: 1 }),
	find: () => ({ toArray: async () => [] }),
	...overrides
})

test('HB-676 add.107: a Mongo list step with done: 1 refuses as corrupt-record', async () => {
	const store = new MongoKeyValueStore(mongoCollection({ find: () => ({ toArray: async () => doneOneIterable({ _id: 'a1' }) }) }))
	await rejectsWithCode(store.list('a'), 'auth-state/corrupt-record')
})

test('HB-676 add.112: a Redis scan batch step with done: 1 refuses as corrupt-record', async () => {
	const client = {
		get: async () => null,
		set: async () => 'OK',
		del: async () => 1,
		keys: async () => [],
		scan: async () => ['0', doneOneIterable('a1')]
	}
	const store = new RedisKeyValueStore(client)
	await rejectsWithCode(store.list('a'), 'auth-state/corrupt-record')
})

test('HB-676 add.107: malformed Mongo set acks refuse as write-failed', async () => {
	for (const ack of [
		{ acknowledged: 0, matchedCount: 1, upsertedCount: 0 },
		{ acknowledged: true, matchedCount: '1', upsertedCount: 0 },
		{ acknowledged: true, matchedCount: 1.5, upsertedCount: 0 },
		{ acknowledged: true, matchedCount: -1, upsertedCount: 0 }
	]) {
		const store = new MongoKeyValueStore(mongoCollection({ updateOne: async () => ack }))
		await rejectsWithCode(store.set('k', 'v'), 'auth-state/write-failed')
	}
})

test('HB-676 add.107: malformed Mongo delete acks refuse as write-failed', async () => {
	for (const ack of [{ acknowledged: 'no', deletedCount: 1 }, { acknowledged: true, deletedCount: '1' }, { acknowledged: 1, deletedCount: 1 }]) {
		const store = new MongoKeyValueStore(mongoCollection({ deleteOne: async () => ack }))
		await rejectsWithCode(store.delete('k'), 'auth-state/write-failed')
	}
})

test('HB-676 add.107: well-formed Mongo acks still resolve', async () => {
	const store = new MongoKeyValueStore(mongoCollection())
	await store.set('k', 'v')
	await store.delete('k')
	const voidAck = new MongoKeyValueStore(mongoCollection({ updateOne: async () => undefined, deleteOne: async () => undefined }))
	await voidAck.set('k', 'v')
	await voidAck.delete('k')
})

test('HB-676 add.112: a Redis DEL ack outside 0/1 refuses as write-failed', async () => {
	for (const ack of [1.5, 2, -1, '1', NaN]) {
		const client = { get: async () => null, set: async () => 'OK', del: async () => ack, keys: async () => [] }
		const store = new RedisKeyValueStore(client)
		await rejectsWithCode(store.delete('k'), 'auth-state/write-failed')
	}
})

test('HB-676 add.112: Redis DEL acks 0, 1 and void still resolve', async () => {
	for (const ack of [0, 1, undefined]) {
		const client = { get: async () => null, set: async () => 'OK', del: async () => ack, keys: async () => [] }
		const store = new RedisKeyValueStore(client)
		await store.delete('k')
	}
})

const legacyCreds = async (registered) => {
	const donor = new EngineSignalProvider(new InMemorySignalStore())
	const identity = await donor.identityKeyPair()
	const noise = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	const b64 = (bytes) => Buffer.from(bytes).toString('base64')
	return {
		registered,
		signedIdentityKey: { public: b64(identity.publicKey.slice(1)), private: b64(identity.privateKey) },
		noiseKey: { public: b64(noise.publicKey.slice(1)), private: b64(noise.privateKey) },
		registrationId: 1234,
		me: { id: '628111@s.whatsapp.net' },
		advSecretKey: b64(Uint8Array.from({ length: 32 }, (_, i) => (7 + i * 7) & 0xff))
	}
}

test('HB-676 add.107: legacy creds with registered: "false" refuse as bad-creds, not a registered migration', async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix324-store-'))
	try {
		await fs.writeFile(path.join(dir, 'creds.json'), JSON.stringify(await legacyCreds('false')))
		await rejectsWithCode(convertLegacyAuthState(dir), 'migration/bad-creds')
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

test('HB-676 add.107: legacy creds with registered: false keep the not-registered verdict; true converts', async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix324-store-'))
	try {
		await fs.writeFile(path.join(dir, 'creds.json'), JSON.stringify(await legacyCreds(false)))
		await rejectsWithCode(convertLegacyAuthState(dir), 'migration/not-registered')
		await fs.writeFile(path.join(dir, 'creds.json'), JSON.stringify(await legacyCreds(true)))
		const result = await convertLegacyAuthState(dir)
		assert.equal(result.creds.registrationId, 1234)
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

test('HB-676 add.112: a skipped-key walk step with done: 1 refuses as bad-result instead of dropping the entry', async () => {
	const donor = new EngineSignalProvider(new InMemorySignalStore())
	const identity = await donor.identityKeyPair()
	const noise = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	const bundle = await donor.ownPreKeyBundle({ oneTimeCount: 1 })
	const signing = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	const result = {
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
		senderKeys: [
			{
				stateKey: 'peer:120363012345678901@g.us:628222.1',
				state: {
					keyId: 7,
					iteration: 2,
					chainKey: new Uint8Array(32).fill(0xaa),
					signingPublicKey: signing.publicKey,
					skippedMessageKeys: new Proxy([{ iteration: 1, messageKey: new Uint8Array(32).fill(0xcc) }], {
						get(target, property, receiver) {
							if (property === Symbol.iterator) {
								return function () {
									let step = 0
									return {
										next() {
											step += 1
											if (step === 1) return { done: 1, value: target[0] }
											return { done: true, value: undefined }
										}
									}
								}
							}

							return Reflect.get(target, property, receiver)
						}
					})
				}
			}
		],
		appStateSyncKeys: [],
		appStateSyncVersions: [],
		lidMappings: [],
		report: []
	}
	const credsStore = new MemoryCredsStore()
	await rejectsWithCode(applyMigration(result, { credsStore, signalStore: new InMemorySignalStore() }), 'migration/bad-result')
	assert.equal(await credsStore.load(), undefined, 'no write may land before the refusal')
})
