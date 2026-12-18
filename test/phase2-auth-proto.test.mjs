// Phase 2 worker tests: D-1481-A (auth-state backends) + D-1481-H
// (history-sync proto, deferred wire shape).
// Spec: spec/catalog-fragments/p2-auth-proto.md.
// Imports the new modules directly by relative dist path — the barrel
// wiring is the coordinator's job, not this worker's.

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { normalizeCredentials } from '../dist/esm/kernel/session/index.js'
import {
	MemoryAuthKeyValueStore,
	makeAuthStateFromStore,
	useMongoAuthState,
	useMysqlAuthState,
	usePostgresAuthState,
	useRedisAuthState,
	useSingleFileAuthState,
	useSqliteAuthState
} from '../dist/esm/store/auth-state.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import {
	HISTORY_SYNC_RECORDED_FIELDS,
	HISTORY_SYNC_RECORDED_MESSAGE_TYPES,
	assertHistorySyncWireShapeKnown
} from '../dist/esm/services/history-sync.js'

// ---- fixtures ---------------------------------------------------------------

const bytes = (fill, length = 32) => Buffer.from(Array.from({ length }, (_, i) => (fill * 37 + i * 13 + 7) & 0xff))

// HB-625 addendum 19 / HB-795 addendum 30: save boundaries
// prove pair consistency and identity != noise.
const donor = new EngineSignalProvider(new InMemorySignalStore())
const genuineIdentity = await donor.identityKeyPair()
const genuineNoise = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
const genuinePreKey = (await donor.generatePreKeys(3, 1))[0]
const genuineSigned = await donor.generateSignedPreKey(7)
const sessionSa = new InMemorySignalStore()
const sessionSb = new InMemorySignalStore()
const sessionA = new EngineSignalProvider(sessionSa)
const sessionB = new EngineSignalProvider(sessionSb)
const rawBundle = await sessionB.ownPreKeyBundle({ oneTimeCount: 1 })
await sessionA.processPeerBundle('628222', {
		registrationId: await sessionB.registrationId(),
		identityKey: (await sessionB.identityKeyPair()).publicKey,
		signedPreKey: { keyId: rawBundle.signedPreKey.keyId, publicKey: rawBundle.signedPreKey.keyPair.publicKey, signature: rawBundle.signedPreKey.signature },
		oneTimePreKey: { keyId: rawBundle.preKeys[0].keyId, publicKey: rawBundle.preKeys[0].keyPair.publicKey }
	})
await sessionA.encryptForPeer('628222', new TextEncoder().encode('seed'))
const SESSION_TEXT = await sessionSa.loadSession('628222.0')
const sampleCreds = () =>
	normalizeCredentials({
		identityKey: { public: Buffer.from(genuineIdentity.publicKey.slice(1)), private: Buffer.from(genuineIdentity.privateKey) },
		noiseKey: { public: Buffer.from(genuineNoise.publicKey.slice(1)), private: Buffer.from(genuineNoise.privateKey) },
		registrationId: 1234,
		me: { id: '628111@s.whatsapp.net', name: 'Uji' },
		advSecretKey: bytes(0x15),
		accountDetails: Buffer.from('account-details-uji', 'utf8')
	})

const exerciseRoundtrip = async (auth, label) => {
	const creds = sampleCreds()
	await auth.credsStore.save(creds)
	assert.deepEqual(await auth.credsStore.load(), creds, `${label}: creds roundtrip`)

	await auth.credsStore.savePairingWindow({ attempts: 2, windowStartedAt: 1700000000000 })
	assert.deepEqual(await auth.credsStore.loadPairingWindow(), { attempts: 2, windowStartedAt: 1700000000000 }, `${label}: pairing window roundtrip`)

	const identity = { publicKey: Buffer.from(genuineIdentity.publicKey), privateKey: Buffer.from(genuineIdentity.privateKey) }
	await auth.signalStore.saveIdentity(identity)
	assert.deepEqual(await auth.signalStore.loadIdentity(), identity, `${label}: identity roundtrip`)

	await auth.signalStore.saveRegistrationId(4321)
	assert.equal(await auth.signalStore.loadRegistrationId(), 4321, `${label}: registration id roundtrip`)

	const preKey = { keyId: 3, keyPair: { publicKey: Buffer.from(genuinePreKey.keyPair.publicKey), privateKey: Buffer.from(genuinePreKey.keyPair.privateKey) } }
	await auth.signalStore.savePreKey(preKey)
	assert.deepEqual(await auth.signalStore.loadPreKey(3), preKey, `${label}: pre-key roundtrip`)
	assert.deepEqual(await auth.signalStore.preKeyIds(), [3], `${label}: pre-key ids`)

	const signed = { keyId: 7, keyPair: { publicKey: Buffer.from(genuineSigned.keyPair.publicKey), privateKey: Buffer.from(genuineSigned.keyPair.privateKey) }, signature: Buffer.from(genuineSigned.signature) }
	await auth.signalStore.saveSignedPreKey(signed)
	assert.deepEqual(await auth.signalStore.loadSignedPreKey(7), signed, `${label}: signed pre-key roundtrip`)
	assert.deepEqual(await auth.signalStore.loadSignedPreKey(), signed, `${label}: newest signed pre-key`)

	await auth.signalStore.saveSession('628222.0', SESSION_TEXT)
	assert.equal(await auth.signalStore.loadSession('628222.0'), SESSION_TEXT, `${label}: session roundtrip`)

	await auth.signalStore.savePeerIdentity('628222', Buffer.from(genuineIdentity.publicKey))
	assert.deepEqual(await auth.signalStore.loadPeerIdentity('628222'), Buffer.from(genuineIdentity.publicKey), `${label}: peer identity roundtrip`)

	// HB-625 add. 12: the save boundary refuses an inconsistent
	// sender-key state, so the round-trip fixture is a genuine
	// provider state (valid distribution envelope, matching signing
	// pair); byte fields stay Buffers, as the backends return them,
	// and one skipped key behind the chain iteration keeps that
	// field covered by the round-trip.
	const donorStore = new InMemorySignalStore()
	const donor = new EngineSignalProvider(donorStore)
	await donor.createGroupSession('120363@g.us')
	await donor.encryptForGroup('120363@g.us', new TextEncoder().encode('m1'))
	const genuine = await donorStore.loadSenderKeyState('own:120363@g.us')
	const senderState = {
		keyId: genuine.keyId,
		iteration: genuine.iteration,
		chainKey: Buffer.from(genuine.chainKey),
		signingPublicKey: Buffer.from(genuine.signingPublicKey),
		signingPrivateKey: Buffer.from(genuine.signingPrivateKey),
		skippedMessageKeys: [{ iteration: 0, messageKey: bytes(0x2c) }],
		distributionMessage: Buffer.from(genuine.distributionMessage)
	}
	await auth.signalStore.saveSenderKeyState('own:120363@g.us', senderState)
	assert.deepEqual(await auth.signalStore.loadSenderKeyState('own:120363@g.us'), senderState, `${label}: sender-key state roundtrip`)

	await auth.signalStore.savePreKeyHighWater(40)
	await auth.signalStore.savePreKeyHighWater(12)
	assert.equal(await auth.signalStore.loadPreKeyHighWater(), 40, `${label}: high-water mark is monotonic`)

	// Removals.
	await auth.signalStore.removePreKey(3)
	assert.equal(await auth.signalStore.loadPreKey(3), undefined, `${label}: pre-key removal`)
	await auth.signalStore.removeSession('628222.0')
	assert.equal(await auth.signalStore.loadSession('628222.0'), undefined, `${label}: session removal`)
	await auth.signalStore.removePeerIdentity('628222')
	assert.equal(await auth.signalStore.loadPeerIdentity('628222'), undefined, `${label}: peer identity removal`)
	await auth.credsStore.clear()
	assert.equal(await auth.credsStore.load(), undefined, `${label}: creds clear`)
	await auth.credsStore.clearPairingWindow()
	assert.equal(await auth.credsStore.loadPairingWindow(), undefined, `${label}: pairing window clear`)
}

const exerciseIsolation = async (authA, authB, label) => {
	await authA.credsStore.save(sampleCreds())
	await authA.signalStore.saveSession('628333.0', SESSION_TEXT)
	assert.equal(await authB.credsStore.load(), undefined, `${label}: creds isolated by namespace`)
	assert.equal(await authB.signalStore.loadSession('628333.0'), undefined, `${label}: keys isolated by namespace`)
	await authA.clearAll()
	assert.equal(await authA.credsStore.load(), undefined, `${label}: clearAll empties own namespace`)
}

// ---- fake drivers -------------------------------------------------------------

class FakeSqlClient {
	constructor() {
		this.rows = new Map()
		this.sqlLog = []
	}

	async execute(sql, params) {
		this.sqlLog.push(sql)
		if (sql.startsWith('CREATE TABLE')) return
		if (sql.startsWith('INSERT')) {
			this.rows.set(params[0], params[1])
			return
		}

		if (sql.startsWith('DELETE')) {
			this.rows.delete(params[0])
			return
		}

		throw new Error(`fake sql: unexpected execute: ${sql}`)
	}

	async query(sql, params) {
		this.sqlLog.push(sql)
		if (sql.includes('LIKE')) {
			// HB-982 addendum 91: the list query filters by an
			// escaped LIKE prefix pattern.
			const prefix = params[0].replace(/%$/, '').replace(/\\(.)/g, '$1')
			return [...this.rows.entries()].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => ({ k, v }))
		}

		if (sql.includes('WHERE')) {
			const value = this.rows.get(params[0])
			return value === undefined ? [] : [{ k: params[0], v: value }]
		}

		return [...this.rows.entries()].map(([k, v]) => ({ k, v }))
	}
}

class FakeMongoCollection {
	constructor() {
		this.docs = new Map()
	}

	async findOne({ _id }) {
		const value = this.docs.get(_id)
		return value === undefined ? null : { _id, value }
	}

	async updateOne({ _id }, { $set }) {
		// Batch 3.0.25 amendment (HB-1015 add. 30): the store
		// now validates the driver acknowledgement, so the
		// fake answers the real UpdateResult shape — counts
		// included — instead of a bare acknowledged flag.
		const existed = this.docs.has(_id)
		this.docs.set(_id, $set.value)
		return {
			acknowledged: true,
			matchedCount: existed ? 1 : 0,
			modifiedCount: existed ? 1 : 0,
			upsertedCount: existed ? 0 : 1,
			upsertedId: existed ? null : _id
		}
	}

	async deleteOne({ _id }) {
		const existed = this.docs.delete(_id)
		return { acknowledged: true, deletedCount: existed ? 1 : 0 }
	}

	find() {
		const docs = this.docs
		return { toArray: async () => [...docs.entries()].map(([_id, value]) => ({ _id, value })) }
	}
}

class FakeRedisClient {
	constructor() {
		this.data = new Map()
	}

	async get(key) {
		return this.data.get(key) ?? null
	}

	async set(key, value) {
		this.data.set(key, value)
		return 'OK'
	}

	async del(key) {
		return this.data.delete(key) ? 1 : 0
	}

	async keys(pattern) {
		const prefix = pattern.endsWith('*') ? pattern.slice(0, -1) : pattern
		return [...this.data.keys()].filter((key) => key.startsWith(prefix))
	}
}

// ---- D-1481-A: generic adapter + memory backend --------------------------------

test('D-1481-A: makeAuthStateFromStore over the in-memory store round-trips creds and keys', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await exerciseRoundtrip(auth, 'memory')
})

test('D-1481-A: namespaces on one shared store are isolated', async () => {
	const store = new MemoryAuthKeyValueStore()
	const a = makeAuthStateFromStore(store, { namespace: 'akun-a' })
	const b = makeAuthStateFromStore(store, { namespace: 'akun-b' })
	await exerciseIsolation(a, b, 'memory')
})

test('D-1481-A: a corrupt stored creds record fails structured, not as empty state', async () => {
	const store = new MemoryAuthKeyValueStore()
	const auth = makeAuthStateFromStore(store)
	await store.set('default:creds', '{bukan json')
	await assert.rejects(auth.credsStore.load(), (error) => error.code === 'auth-state/corrupt-record')
})

test('D-1481-A: invalid namespace and invalid store are config errors', () => {
	assert.throws(() => makeAuthStateFromStore(new MemoryAuthKeyValueStore(), { namespace: 'ada spasi' }), (error) => error.code === 'config/invalid-namespace')
	assert.throws(() => makeAuthStateFromStore({}), (error) => error.code === 'config/invalid-auth-store')
})

test('D-1481-A: dispose closes the auth state with a structured error', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	auth.dispose()
	await assert.rejects(auth.credsStore.load(), (error) => error.code === 'auth-state/closed')
})

// ---- D-1481-A: single-file backend ----------------------------------------------

test('D-1481-A: single-file backend round-trips and re-reads from disk in a fresh instance', async (t) => {
	const dir = await mkdtemp(path.join(tmpdir(), 'p2-auth-'))
	t.after(async () => rm(dir, { recursive: true, force: true }))
	const file = path.join(dir, 'nested', 'auth.json')

	const first = useSingleFileAuthState(file)
	await exerciseRoundtrip(first, 'single-file')
	first.dispose()

	const onDisk = JSON.parse(await readFile(file, 'utf8'))
	assert.equal(onDisk.version, 1)
	assert.equal(typeof onDisk.entries, 'object')

	const second = useSingleFileAuthState(file)
	await second.credsStore.save(sampleCreds())
	await second.signalStore.saveSession('628444.9', SESSION_TEXT)
	second.dispose()

	const third = useSingleFileAuthState(file)
	assert.deepEqual(await third.credsStore.load(), sampleCreds())
	assert.equal(await third.signalStore.loadSession('628444.9'), SESSION_TEXT)
	third.dispose()
})

test('D-1481-A: single-file namespaces on one file are isolated', async (t) => {
	const dir = await mkdtemp(path.join(tmpdir(), 'p2-auth-'))
	t.after(async () => rm(dir, { recursive: true, force: true }))
	const { SingleFileKeyValueStore } = await import('../dist/esm/store/auth-state.js')
	const shared = new SingleFileKeyValueStore(path.join(dir, 'auth.json'))
	const a = makeAuthStateFromStore(shared, { namespace: 'satu' })
	const b = makeAuthStateFromStore(shared, { namespace: 'dua' })
	await exerciseIsolation(a, b, 'single-file')
})

test('D-1481-A: a corrupt single-file store fails structured on load', async (t) => {
	const dir = await mkdtemp(path.join(tmpdir(), 'p2-auth-'))
	t.after(async () => rm(dir, { recursive: true, force: true }))
	const file = path.join(dir, 'auth.json')
	await writeFile(file, 'ini bukan json sama sekali', 'utf8')
	const auth = useSingleFileAuthState(file)
	await assert.rejects(auth.credsStore.load(), (error) => error.code === 'auth-state/corrupt-file')

	await writeFile(file, JSON.stringify({ version: 99, entries: {} }), 'utf8')
	const auth2 = useSingleFileAuthState(file)
	await assert.rejects(auth2.signalStore.loadIdentity(), (error) => error.code === 'auth-state/corrupt-file')
})

// ---- D-1481-A: external backends over fake drivers --------------------------------

test('D-1481-A: sqlite backend round-trips over a fake SQL client (ON CONFLICT upsert)', async () => {
	const client = new FakeSqlClient()
	const auth = useSqliteAuthState(client)
	await exerciseRoundtrip(auth, 'sqlite')
	assert.ok(client.sqlLog.some((sql) => sql.includes('ON CONFLICT(k) DO UPDATE')), 'sqlite upsert dialect recorded')
	const other = useSqliteAuthState(client, { namespace: 'lain' })
	await exerciseIsolation(auth, other, 'sqlite')
})

test('D-1481-A: mysql backend round-trips over a fake SQL client (ON DUPLICATE KEY upsert)', async () => {
	const client = new FakeSqlClient()
	const auth = useMysqlAuthState(client)
	await exerciseRoundtrip(auth, 'mysql')
	assert.ok(client.sqlLog.some((sql) => sql.includes('ON DUPLICATE KEY UPDATE')), 'mysql upsert dialect recorded')
})

test('D-1481-A: postgres backend round-trips over a fake SQL client ($n placeholders)', async () => {
	const client = new FakeSqlClient()
	const auth = usePostgresAuthState(client)
	await exerciseRoundtrip(auth, 'postgres')
	assert.ok(client.sqlLog.some((sql) => sql.includes('$1')), 'postgres placeholder dialect recorded')
	const other = usePostgresAuthState(client, { namespace: 'lain' })
	await exerciseIsolation(auth, other, 'postgres')
})

test('D-1481-A: mongo backend round-trips over a fake collection', async () => {
	const collection = new FakeMongoCollection()
	const auth = useMongoAuthState(collection)
	await exerciseRoundtrip(auth, 'mongo')
	const other = useMongoAuthState(collection, { namespace: 'lain' })
	await exerciseIsolation(auth, other, 'mongo')
})

test('D-1481-A: redis backend round-trips over a fake client and prefixes keys', async () => {
	const client = new FakeRedisClient()
	const auth = useRedisAuthState(client)
	await exerciseRoundtrip(auth, 'redis')
	assert.ok([...client.data.keys()].every((key) => key.startsWith('auth:default:')), 'every redis key carries backend + namespace prefix')
	const other = useRedisAuthState(client, { namespace: 'lain' })
	await exerciseIsolation(auth, other, 'redis')
})

test('D-1481-A: external factories reject missing or malformed clients as config errors', () => {
	assert.throws(() => useSqliteAuthState(null), (error) => error.code === 'config/invalid-sql-client')
	assert.throws(() => useMongoAuthState({}), (error) => error.code === 'config/invalid-mongo-collection')
	assert.throws(() => useRedisAuthState({ get: async () => null }), (error) => error.code === 'config/invalid-redis-client')
	assert.throws(() => useSqliteAuthState(new FakeSqlClient(), { table: 'tabel;DROP' }), (error) => error.code === 'config/invalid-table')
})

// ---- D-1481-H: history-sync proto — deferred wire shape ----------------------------

test('D-1481-H: the recorded registry carries exactly the names from the recon record', () => {
	assert.deepEqual([...HISTORY_SYNC_RECORDED_MESSAGE_TYPES], ['RecoverableHistoryConversation'])
	assert.deepEqual(
		[...HISTORY_SYNC_RECORDED_FIELDS],
		[
			'historyChatId',
			'groupHistoryToggleMode',
			'omittedConversationsProvided',
			'supportOmittedConversationIndex',
			'knownEpoch',
			'mutationNames',
			'refreshSupported',
			'isCtwaMessageReceived',
			'webviewInteraction',
			'transcript'
		]
	)
})

test('D-1481-H: requesting a wire shape fails structured (deferred), never encodes a guess', () => {
	for (const name of [...HISTORY_SYNC_RECORDED_MESSAGE_TYPES, ...HISTORY_SYNC_RECORDED_FIELDS]) {
		assert.throws(() => assertHistorySyncWireShapeKnown(name), (error) => error.code === 'content/history-sync-wire-shape-deferred' && error.context.recordedName === name)
	}
})
