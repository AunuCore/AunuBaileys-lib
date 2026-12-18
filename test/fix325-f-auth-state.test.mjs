// fix325-f-auth-state.test.mjs — Batch 3.0.25 regression
// tests (group F, store/auth/migration):
// - HB-982 add. 126: SQL list() wedged on a foreign row
//   with a non-string k.
// - HB-1015 add. 28: Redis SET acks other than 'OK'/void
//   resolved as landed writes.
// - HB-1015 add. 30/32: Mongo acks outside the known
//   landed shapes (and impossible counts) resolved as
//   landed writes/deletes.
// - HB-1015 add. 33: a SQL [undefined] row read as absent.
// - HB-1015 add. 29: stored records with unknown keys
//   read as different records (creds mee, pairingCod,
//   pre-key/sender-key foreign fields, session envelope).
// - HB-1015 add. 34: stored-creds corruption answered
//   three vocabularies; the load path now answers
//   auth-state/corrupt-record throughout.
// - HB-1043 add. 12: backend awaits were unbounded — a
//   never-settling backend parked load/save/clearAll.
// - HB-695 add. 13: adapter sender-key eviction dropped
//   CURRENT slots before fallbacks; load hits did not
//   refresh recency.
// - HB-725 add. 5: the trim walk cap disabled trimming
//   past 50.000 keys under one prefix.
// - HB-732 add. 5: adapter clear() left the pairing
//   window behind.
// - HB-729 add. 19: unknown auth-state option keys
//   (namespce, tabl, keyPrefx, onEvic) silently dropped.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	MemoryAuthKeyValueStore,
	MongoKeyValueStore,
	RedisKeyValueStore,
	SqlKeyValueStore,
	makeAuthStateFromStore,
	useMongoAuthState,
	useRedisAuthState,
	useSqliteAuthState
} from '../dist/esm/store/auth-state.js'
import { normalizeCredentials } from '../dist/esm/kernel/session/creds.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'

const hasCode = (code) => (err) => err && err.code === code

const rejectsWithCode = async (promise, code) => {
	await assert.rejects(promise, (err) => {
		assert.equal(err?.code, code, `expected ${code}, got ${err?.code ?? err}`)
		return true
	})
}

const pair = () => {
	const generated = generateX25519KeyPair()
	return { public: generated.publicKey, private: generated.privateKey }
}

const creds = (extra = {}) =>
	normalizeCredentials({
		identityKey: pair(),
		noiseKey: pair(),
		registrationId: 4242,
		me: { id: '628111@s.whatsapp.net' },
		...extra
	})

const signingPair = () => {
	const generated = generateX25519KeyPair()
	return {
		publicKey: Buffer.concat([Buffer.from([0x05]), generated.publicKey]),
		privateKey: generated.privateKey
	}
}

const senderState = (keyId = 7) => ({
	keyId,
	iteration: 0,
	chainKey: new Uint8Array(32).fill(3),
	signingPublicKey: signingPair().publicKey,
	skippedMessageKeys: []
})

test('HB-982 add.126: SQL list steps over a foreign row with a non-string k', async () => {
	const rows = [{ k: 42 }, { k: 'default:creds' }, { k: null }, { k: 'other:creds' }]
	const client = {
		execute: async () => {},
		query: async (sql) => (sql.startsWith('SELECT k AS k, v') ? [] : rows)
	}
	const store = new SqlKeyValueStore(client, 'sqlite')
	assert.deepEqual(await store.list('default:'), ['default:creds'])
})

test('HB-1015 add.33: a SQL [undefined] row is corrupt, not absent', async () => {
	const client = {
		execute: async () => {},
		query: async (sql) => (sql.startsWith('SELECT k AS k, v') ? [undefined] : [])
	}
	const store = new SqlKeyValueStore(client, 'sqlite')
	await rejectsWithCode(store.get('default:creds'), 'auth-state/corrupt-record')
	const sparse = {
		execute: async () => {},
		query: async (sql) => (sql.startsWith('SELECT k AS k, v') ? [,] : [])
	}
	await rejectsWithCode(new SqlKeyValueStore(sparse, 'sqlite').get('default:creds'), 'auth-state/corrupt-record')
	const empty = {
		execute: async () => {},
		query: async () => []
	}
	assert.equal(await new SqlKeyValueStore(empty, 'sqlite').get('default:creds'), undefined, 'a genuinely absent key still reads absent')
})

test('HB-1015 add.28: Redis SET accepts only OK/void acknowledgements', async () => {
	const makeClient = (ack) => {
		const data = new Map()
		return {
			data,
			get: async (key) => data.get(key) ?? null,
			set: async (key, value) => {
				if (ack === 'OK' || ack === undefined) {
					data.set(key, value)
				}

				return ack
			},
			del: async () => 1,
			keys: async () => [...data.keys()]
		}
	}
	for (const badAck of [false, 0, 'ERR something', {}, null, 42]) {
		const store = new RedisKeyValueStore(makeClient(badAck))
		await rejectsWithCode(store.set('k', 'v'), 'auth-state/write-failed')
	}

	const okClient = makeClient('OK')
	const okStore = new RedisKeyValueStore(okClient)
	await okStore.set('k', 'v')
	assert.equal(await okStore.get('k'), 'v')
	const voidStore = new RedisKeyValueStore(makeClient(undefined))
	await voidStore.set('k', 'v')
	assert.equal(await voidStore.get('k'), 'v', 'a void ack still lands')
})

test('HB-1015 add.30/32: Mongo acks outside the landed shapes refuse', async () => {
	const makeCollection = (setAck, deleteAck) => {
		const docs = new Map()
		return {
			docs,
			findOne: async ({ _id }) => docs.get(_id) ?? null,
			updateOne: async ({ _id }, update) => {
				if (setAck === undefined || (setAck && typeof setAck === 'object' && !Array.isArray(setAck) && setAck.acknowledged !== false)) {
					docs.set(_id, { _id, value: update.$set.value })
				}

				return setAck
			},
			deleteOne: async ({ _id }) => {
				if (deleteAck === undefined || (deleteAck && typeof deleteAck === 'object' && deleteAck.acknowledged === true)) {
					docs.delete(_id)
				}

				return deleteAck
			},
			find: () => ({ toArray: async () => [...docs.values()] })
		}
	}
	const badSetAcks = [false, 0, 'ERR', [], 42, {}, { acknowledged: true }, { matchedCount: 2, upsertedCount: 0 }, { matchedCount: 1, upsertedCount: 1 }, { matchedCount: 0, upsertedCount: 0 }]
	for (const ack of badSetAcks) {
		const store = new MongoKeyValueStore(makeCollection(ack, { acknowledged: true, deletedCount: 1 }))
		await rejectsWithCode(store.set('k', 'v'), 'auth-state/write-failed')
	}

	const goodStore = new MongoKeyValueStore(makeCollection({ acknowledged: true, matchedCount: 0, upsertedCount: 1, modifiedCount: 0 }, { acknowledged: true, deletedCount: 1 }))
	await goodStore.set('k', 'v')
	assert.equal(await goodStore.get('k'), 'v', 'a driver-shaped ack lands')
	await goodStore.delete('k')
	assert.equal(await goodStore.get('k'), undefined)

	const voidStore = new MongoKeyValueStore(makeCollection(undefined, undefined))
	await voidStore.set('k', 'v')
	assert.equal(await voidStore.get('k'), 'v', 'a void ack still lands')

	for (const ack of [false, 0, 'ERR', [], {}, { acknowledged: true, deletedCount: 2 }, { acknowledged: false, deletedCount: 0 }]) {
		const store = new MongoKeyValueStore(makeCollection({ acknowledged: true, matchedCount: 1, upsertedCount: 0 }, ack))
		await store.set('k', 'v')
		await rejectsWithCode(store.delete('k'), 'auth-state/write-failed')
	}

	const absentDelete = new MongoKeyValueStore(makeCollection(undefined, { acknowledged: true, deletedCount: 0 }))
	await absentDelete.delete('missing')
})

test('HB-1043 add.12: a never-settling backend fails structured at the bound and the queue advances', async () => {
	const hanging = {
		get: () => new Promise(() => {}),
		set: () => new Promise(() => {}),
		delete: () => new Promise(() => {}),
		list: () => new Promise(() => {})
	}
	const auth = makeAuthStateFromStore(hanging, { backendTimeoutMs: 60 })
	await rejectsWithCode(auth.credsStore.load(), 'auth-state/backend-failed')
	const savePromise = auth.credsStore.save(creds())
	const queuedSave = auth.credsStore.save(creds())
	// Dispose while the first save's backend call is in
	// flight: it fails at the bound, and the queued save
	// then meets the closed verdict instead of parking.
	await new Promise((resolve) => setTimeout(resolve, 25))
	auth.dispose()
	await rejectsWithCode(savePromise, 'auth-state/backend-failed')
	await rejectsWithCode(queuedSave, 'auth-state/closed')
	await rejectsWithCode(auth.clearAll(), 'auth-state/closed')
})

test('HB-1043 add.12: SQL ensureTable against a hanging client settles structured', async () => {
	const client = {
		execute: () => new Promise(() => {}),
		query: async () => []
	}
	const auth = useSqliteAuthState(client, { backendTimeoutMs: 40 })
	await rejectsWithCode(auth.credsStore.load(), 'auth-state/backend-failed')
	auth.dispose()
})

test('HB-1015 add.29/34: stored records with unknown keys are corrupt-record on load', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const auth = makeAuthStateFromStore(backend)
	await auth.credsStore.save(creds())
	const storedText = await backend.get('default:creds')
	const record = JSON.parse(storedText)

	// creds `mee`: reads as corrupt, not as an
	// unregistered identity.
	const mee = { ...record, mee: record.me }
	delete mee.me
	await backend.set('default:creds', JSON.stringify(mee))
	await rejectsWithCode(auth.credsStore.load(), 'auth-state/corrupt-record')

	// pairingCod: the placeholder defence cannot be
	// demoted by a typo'd key.
	const pairingCod = { ...record, pairingCod: '12345678' }
	await backend.set('default:creds', JSON.stringify(pairingCod))
	await rejectsWithCode(auth.credsStore.load(), 'auth-state/corrupt-record')

	// A foreign field beside the record.
	await backend.set('default:creds', JSON.stringify({ ...record, foreignField: 1 }))
	await rejectsWithCode(auth.credsStore.load(), 'auth-state/corrupt-record')

	// Corruption the normalization boundary diagnoses
	// (bad registrationId) answers the load vocabulary.
	await backend.set('default:creds', JSON.stringify({ ...record, registrationId: 99999 }))
	await rejectsWithCode(auth.credsStore.load(), 'auth-state/corrupt-record')
	await backend.set('default:creds', JSON.stringify({ ...record, registrationId: 'x' }))
	await rejectsWithCode(auth.credsStore.load(), 'auth-state/corrupt-record')

	await backend.set('default:creds', storedText)
	assert.ok(await auth.credsStore.load(), 'the honest record still loads')
	auth.dispose()
})

test('HB-1015 add.29: pre-key and sender-key records with foreign keys are corrupt on load', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const auth = makeAuthStateFromStore(backend)
	const signing = signingPair()
	await auth.signalStore.savePreKey({ keyId: 7, keyPair: signing })
	const preKeyText = await backend.get('default:pre-key:7')
	await backend.set('default:pre-key:7', JSON.stringify({ ...JSON.parse(preKeyText), foreign: 1 }))
	await rejectsWithCode(auth.signalStore.loadPreKey(7), 'auth-state/corrupt-record')
	await backend.set('default:pre-key:7', preKeyText)
	assert.ok(await auth.signalStore.loadPreKey(7))

	await auth.signalStore.saveSenderKeyState('peer:628111', senderState())
	const stateText = await backend.get('default:sender-key:peer:628111')
	await backend.set('default:sender-key:peer:628111', JSON.stringify({ ...JSON.parse(stateText), foreign: 1 }))
	await rejectsWithCode(auth.signalStore.loadSenderKeyState('peer:628111'), 'auth-state/corrupt-record')
	const skippedForeign = JSON.parse(stateText)
	skippedForeign.skippedMessageKeys = [{ iteration: 0, messageKey: Buffer.alloc(32).toString('base64'), foreign: 1 }]
	await backend.set('default:sender-key:peer:628111', JSON.stringify(skippedForeign))
	await rejectsWithCode(auth.signalStore.loadSenderKeyState('peer:628111'), 'auth-state/corrupt-record')
	await backend.set('default:sender-key:peer:628111', stateText)
	assert.ok(await auth.signalStore.loadSenderKeyState('peer:628111'))
	auth.dispose()
})

test('HB-1015 add.29: a session record with a foreign envelope key is corrupt on load and refused on save', async () => {
	const { EngineSignalProvider, InMemorySignalStore } = await import('../dist/esm/signal/index.js')
	const sa = new InMemorySignalStore()
	const sb = new InMemorySignalStore()
	const a = new EngineSignalProvider(sa)
	const b = new EngineSignalProvider(sb)
	const bundle = await b.ownPreKeyBundle({ oneTimeCount: 1 })
	await a.processPeerBundle('628222', {
		registrationId: await b.registrationId(),
		identityKey: (await b.identityKeyPair()).publicKey,
		signedPreKey: { keyId: bundle.signedPreKey.keyId, publicKey: bundle.signedPreKey.keyPair.publicKey, signature: bundle.signedPreKey.signature },
		oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
	})
	await a.encryptForPeer('628222', new TextEncoder().encode('seed'))
	const sessionText = await sa.loadSession('628222.0')
	assert.ok(sessionText)

	const backend = new MemoryAuthKeyValueStore()
	const auth = makeAuthStateFromStore(backend)
	await auth.signalStore.saveSession('628222.0', sessionText)
	assert.equal(await auth.signalStore.loadSession('628222.0'), sessionText, 'the honest envelope round-trips')

	const tampered = JSON.stringify({ ...JSON.parse(sessionText), foreignEnvelope: true })
	await rejectsWithCode(auth.signalStore.saveSession('628222.0', tampered), 'auth-state/invalid-record')
	await backend.set('default:session:628222.0', tampered)
	await rejectsWithCode(auth.signalStore.loadSession('628222.0'), 'auth-state/corrupt-record')
	auth.dispose()
})

test('HB-695 add.13: sender-key eviction drops previous slots before CURRENT slots; load refreshes recency', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const auth = makeAuthStateFromStore(backend)
	const store = auth.signalStore
	// Fill to the 1000 cap: 999 CURRENT slots + 1 previous
	// slot written LAST (freshest by write age). One more
	// CURRENT save must evict the previous slot, not a
	// CURRENT one.
	for (let index = 0; index < 999; index += 1) {
		await store.saveSenderKeyState(`peer:group-${index}`, senderState(index))
	}

	await store.saveSenderKeyState('peer-previous:group-0', senderState(10_000))
	await store.saveSenderKeyState('peer:group-new', senderState(10_001))
	assert.equal(await store.loadSenderKeyState('peer-previous:group-0'), undefined, 'the previous slot is the victim')
	assert.ok(await store.loadSenderKeyState('peer:group-0'), 'the oldest CURRENT slot survives')
	assert.ok(await store.loadSenderKeyState('peer:group-new'))

	// Load recency: read group-1 (hot), then save enough
	// filler CURRENT slots to force evictions — the hot
	// slot must outlive colder ones written before it.
	await store.loadSenderKeyState('peer:group-1')
	for (let index = 0; index < 5; index += 1) {
		await store.saveSenderKeyState(`peer:filler-${index}`, senderState(20_000 + index))
	}

	assert.ok(await store.loadSenderKeyState('peer:group-1'), 'the load-refreshed slot survives eviction')
	auth.dispose()
})

test('HB-725 add.5: the trim keeps working past 50.000 keys under one prefix', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const auth = makeAuthStateFromStore(backend)
	// Seed 51.000 sender-key records directly (a legacy
	// or foreign writer past the old walk cap), then save
	// through the adapter: the trim must shrink the
	// collection toward its 1000 cap instead of dying on
	// the enumeration refusal.
	const seedState = senderState(1)
	const seedBackend = makeAuthStateFromStore(backend, { namespace: 'seed' })
	await seedBackend.signalStore.saveSenderKeyState('peer:seed', seedState)
	const encoded = await backend.get('seed:sender-key:peer:seed')
	// Batch 3.0.27 (HB-982 add.159): backend.set now enforces the
	// 50.000 entry ceiling, so the legacy flood lands through a
	// raw Map-backed view of the same backend entries.
	const rawEntries = backend.entries ?? null
	for (let index = 0; index < 51_000; index += 1) {
		if (rawEntries) rawEntries.set(`default:sender-key:peer:bulk-${index}`, encoded)
		else await backend.set(`default:sender-key:peer:bulk-${index}`, encoded)
	}

	await auth.signalStore.saveSenderKeyState('peer:fresh', senderState(2))
	const afterFirst = (await backend.list('default:sender-key:')).length
	// Since HB-725 addendum 7 one trim pass deletes at most
	// 1.000 victims; the collection shrinks per save and
	// converges over later saves instead of dying on the
	// enumeration refusal. Batch 3.0.27 (HB-982 add.159):
	// the first save additionally trims until the backend
	// entry ceiling admits the write, so it may free more
	// than one batch — what matters is it shrinks and lands.
	assert.ok(afterFirst < 51_001 && afterFirst >= 48_001, `the first trim shrinks the collection, got ${afterFirst}`)
	let afterSecond = afterFirst
	for (let round = 0; round < 60 && afterSecond > 1001; round += 1) {
		await auth.signalStore.saveSenderKeyState('peer:fresh-2', senderState(3))
		afterSecond = (await backend.list('default:sender-key:')).length
	}

	assert.ok(afterSecond <= 1001, `the trim converges to the cap, got ${afterSecond}`)
	assert.ok(await auth.signalStore.loadSenderKeyState('peer:fresh-2'), 'the just-saved record survives its own trim')
	auth.dispose()
	seedBackend.dispose()
})

test('HB-732 add.5: adapter clear() removes the pairing window with the creds', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const auth = makeAuthStateFromStore(backend)
	await auth.credsStore.save(creds())
	await auth.credsStore.savePairingWindow({ attempts: 5, windowStartedAt: Date.now() - 1000 })
	assert.equal((await auth.credsStore.loadPairingWindow()).attempts, 5)
	await auth.credsStore.clear()
	assert.equal(await auth.credsStore.load(), undefined)
	assert.equal(await auth.credsStore.loadPairingWindow(), undefined, 'the next identity inherits no spent budget')
	auth.dispose()
})

test('HB-729 add.19: unknown auth-state option keys refuse at every factory', async () => {
	const backend = new MemoryAuthKeyValueStore()
	assert.throws(() => makeAuthStateFromStore(backend, { namespce: 'tenant-b' }), hasCode('config/invalid-options'))
	assert.throws(() => makeAuthStateFromStore(backend, { onEvic: () => {} }), hasCode('config/invalid-options'))
	assert.throws(() => makeAuthStateFromStore(backend, { backendTimeoutMS: -5 }), hasCode('config/invalid-options'))
	assert.throws(() => makeAuthStateFromStore(backend, { backendTimeoutMs: -5 }), hasCode('config/invalid-backend-timeout'))

	const sqlClient = { execute: async () => {}, query: async () => [] }
	assert.throws(() => useSqliteAuthState(sqlClient, { tabl: 'tenant_auth' }), hasCode('config/invalid-options'))

	const redisClient = { get: async () => null, set: async () => 'OK', del: async () => 1, keys: async () => [] }
	assert.throws(() => useRedisAuthState(redisClient, { keyPrefx: 'tenant:' }), hasCode('config/invalid-options'))

	const mongoCollection = {
		findOne: async () => null,
		updateOne: async () => undefined,
		deleteOne: async () => undefined,
		find: () => ({ toArray: async () => [] })
	}
	assert.throws(() => useMongoAuthState(mongoCollection, { namespce: 'x' }), hasCode('config/invalid-options'))

	// The namespace typo no longer merges tenants: a
	// correctly spelled namespace stays isolated.
	const tenantA = makeAuthStateFromStore(backend, { namespace: 'tenant-a' })
	await tenantA.credsStore.save(creds())
	const tenantB = makeAuthStateFromStore(backend, { namespace: 'tenant-b' })
	assert.equal(await tenantB.credsStore.load(), undefined, 'tenant-b cannot read tenant-a creds')
	tenantA.dispose()
	tenantB.dispose()
})
