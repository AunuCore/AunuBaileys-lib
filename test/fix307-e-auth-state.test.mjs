// fix307-e-auth-state.test.mjs — Batch E regression tests: the
// auth-state factories and stores (src/store/auth-state.ts), the
// version store (src/services/version-store.ts) and the in-memory
// signal store's retired-id eviction (src/signal/memory-store.ts).
//
// HB-802: createVersionStore did not validate the shape of an
//   injected `storage` port — null / {} / {read:'x'} passed
//   construction and threw a raw TypeError from remembered() /
//   resolve() instead of a structured error.
// HB-808: all seven auth-state factories threw a raw TypeError on
//   an explicit `options: null` — the default parameter only
//   covers `undefined`, and the first dereference (onEvict /
//   table / keyPrefix) happened before any guard.
// HB-824: SqlKeyValueStore accepted a non-string `table` that
//   coerced into a valid identifier (null -> "null", true ->
//   "true", ['a'] -> "a") and never validated `dialect` — an
//   unknown dialect silently fell into the sqlite branches.
// HB-860: savePreKeyHighWater over a corrupt stored mark silently
//   RESOLVED without writing — 'abc' read as NaN (value > NaN is
//   false) and '999999999999999999999' as an unreachable 1e21 —
//   while loadPreKeyHighWater throws corrupt-record for the same
//   value, so a corrupt mark locked itself in permanently.
// HB-788 add. 1: the retired sender-key-id eviction in
//   InMemorySignalStore was silent — no onEvict hook call and no
//   count in evictionCounts(), unlike the sender-key state
//   collection beside it and unlike the auth-state adapter.
//
// Fully offline, against in-memory stores.

import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createVersionStore } from '../dist/esm/services/version-store.js'
import { InMemorySignalStore } from '../dist/esm/signal/memory-store.js'
import {
	MemoryAuthKeyValueStore,
	SqlKeyValueStore,
	makeAuthStateFromStore,
	useMongoAuthState,
	useMysqlAuthState,
	usePostgresAuthState,
	useRedisAuthState,
	useSingleFileAuthState,
	useSqliteAuthState
} from '../dist/esm/store/index.js'

const hasCode = (code) => (err) => err && err.code === code && !(err instanceof TypeError)

// ---- HB-802 -----------------------------------------------------------------

test('HB-802: createVersionStore rejects a malformed storage port at construction', () => {
	const valid = { read: async () => undefined, write: async () => {} }
	for (const bad of [null, {}, { read: 'x' }, { read: async () => undefined }, { write: async () => {} }, 42, 'store']) {
		assert.throws(() => createVersionStore({ storage: bad }), hasCode('runtime/version-invalid-options'))
	}

	// Control: a shape-valid storage port constructs and answers.
	const store = createVersionStore({ storage: valid, fetchLatest: async () => [2, 3000, 1056665813] })
	assert.ok(store)
})

test('HB-802: a valid storage port is actually used (remembered + resolve)', async () => {
	let text
	const store = createVersionStore({
		storage: {
			read: async () => text,
			write: async (value) => {
				text = value
			}
		},
		fetchLatest: async () => [2, 3000, 1056665813]
	})
	assert.equal(await store.remembered(), undefined)
	assert.deepEqual(await store.resolve(), [2, 3000, 1056665813])
	assert.equal(text, JSON.stringify({ version: [2, 3000, 1056665813] }))
	assert.deepEqual(await store.remembered(), [2, 3000, 1056665813])
})

// ---- HB-808 -----------------------------------------------------------------

const fakeSqlClient = () => ({ execute: async () => {}, query: async () => [] })
const fakeMongoCollection = () => ({
	findOne: async () => null,
	updateOne: async () => {},
	deleteOne: async () => {},
	find: () => ({ toArray: async () => [] })
})
const fakeRedisClient = () => ({ get: async () => null, set: async () => {}, del: async () => {}, keys: async () => [] })

test('HB-808: every auth-state factory rejects an explicit null options with a structured error', () => {
	const store = new MemoryAuthKeyValueStore()
	assert.throws(() => makeAuthStateFromStore(store, null), hasCode('config/invalid-options'))
	assert.throws(() => useSingleFileAuthState(join(tmpdir(), 'fix307-e-single.json'), null), hasCode('config/invalid-options'))
	assert.throws(() => useMongoAuthState(fakeMongoCollection(), null), hasCode('config/invalid-options'))
	assert.throws(() => useSqliteAuthState(fakeSqlClient(), null), hasCode('config/invalid-options'))
	assert.throws(() => useMysqlAuthState(fakeSqlClient(), null), hasCode('config/invalid-options'))
	assert.throws(() => usePostgresAuthState(fakeSqlClient(), null), hasCode('config/invalid-options'))
	assert.throws(() => useRedisAuthState(fakeRedisClient(), null), hasCode('config/invalid-options'))
})

test('HB-808 control: undefined / empty options still construct every factory', () => {
	const store = new MemoryAuthKeyValueStore()
	assert.ok(makeAuthStateFromStore(store))
	assert.ok(makeAuthStateFromStore(store, {}))
	assert.ok(useSingleFileAuthState(join(tmpdir(), 'fix307-e-single.json')))
	assert.ok(useMongoAuthState(fakeMongoCollection()))
	assert.ok(useSqliteAuthState(fakeSqlClient()))
	assert.ok(useMysqlAuthState(fakeSqlClient()))
	assert.ok(usePostgresAuthState(fakeSqlClient()))
	assert.ok(useRedisAuthState(fakeRedisClient()))
})

// ---- HB-824 -----------------------------------------------------------------

test('HB-824: SqlKeyValueStore rejects a non-string table before the shape test coerces it', () => {
	const client = fakeSqlClient()
	for (const bad of [null, true, 42, ['a'], { name: 'auth_state' }]) {
		assert.throws(() => new SqlKeyValueStore(client, 'sqlite', bad), hasCode('config/invalid-table'))
	}

	// Controls: a plain string identifier constructs, and the
	// shape failure for a bad string still carries the same code.
	assert.ok(new SqlKeyValueStore(client, 'sqlite', 'auth_state'))
	assert.throws(() => new SqlKeyValueStore(client, 'sqlite', ''), hasCode('config/invalid-table'))
	assert.throws(() => new SqlKeyValueStore(client, 'sqlite', 'has space'), hasCode('config/invalid-table'))
})

test('HB-824: SqlKeyValueStore rejects an unknown dialect instead of falling into the sqlite branches', () => {
	const client = fakeSqlClient()
	for (const bad of ['bogus', 'SQLITE', '', null]) {
		assert.throws(() => new SqlKeyValueStore(client, bad, 'auth_state'), hasCode('config/invalid-dialect'))
	}

	// Controls: every dialect the tree actually supports constructs.
	assert.ok(new SqlKeyValueStore(client, 'sqlite', 'auth_state'))
	assert.ok(new SqlKeyValueStore(client, 'mysql', 'auth_state'))
	assert.ok(new SqlKeyValueStore(client, 'postgres', 'auth_state'))
})

// ---- HB-860 -----------------------------------------------------------------

test('HB-860: savePreKeyHighWater over a corrupt stored mark writes the new mark', async () => {
	const store = new MemoryAuthKeyValueStore()
	await store.set('default:pre-key-high-water', 'abc')
	const auth = makeAuthStateFromStore(store, {})
	await auth.signalStore.savePreKeyHighWater(5)
	assert.equal(await store.get('default:pre-key-high-water'), '5', 'the corrupt mark must be overwritten')
	assert.equal(await auth.signalStore.loadPreKeyHighWater(), 5, 'the load must read the repaired mark back')
})

test('HB-860: savePreKeyHighWater over a huge (unreachable) stored mark writes the new mark', async () => {
	const store = new MemoryAuthKeyValueStore()
	await store.set('default:pre-key-high-water', '999999999999999999999')
	const auth = makeAuthStateFromStore(store, {})
	await auth.signalStore.savePreKeyHighWater(5)
	assert.equal(await store.get('default:pre-key-high-water'), '5')
	assert.equal(await auth.signalStore.loadPreKeyHighWater(), 5)
})

test('HB-860 control: monotonicity over a valid mark is untouched', async () => {
	const store = new MemoryAuthKeyValueStore()
	await store.set('default:pre-key-high-water', '3')
	const auth = makeAuthStateFromStore(store, {})
	await auth.signalStore.savePreKeyHighWater(5)
	assert.equal(await store.get('default:pre-key-high-water'), '5')
	assert.equal(await auth.signalStore.loadPreKeyHighWater(), 5)
	// A stale writer still never moves the mark backwards.
	await auth.signalStore.savePreKeyHighWater(2)
	assert.equal(await store.get('default:pre-key-high-water'), '5')
})

// ---- HB-788 add. 1 -----------------------------------------------------------

test('HB-788 add. 1: a retired sender-key-id eviction in the memory store is counted and hooked', async () => {
	const evicted = []
	const store = new InMemorySignalStore({ onEvict: (eviction) => evicted.push(eviction) })
	// 1001 distinct state keys against the 1000-entry cap evict the oldest.
	for (let i = 0; i <= 1000; i += 1) {
		await store.saveRetiredSenderKeyIds(`g${i}`, [i])
	}

	assert.equal(await store.loadRetiredSenderKeyIds('g0'), undefined, 'the oldest state key must be evicted')
	assert.deepEqual(await store.loadRetiredSenderKeyIds('g1000'), [1000])
	assert.equal(store.evictionCounts().senderKey, 1, 'the eviction must be counted under senderKey')
	// Fixture amended for fix1757 (HB-788 addendum 2):
	// collections sharing an eviction kind prefix their
	// event keys with the collection name, exactly like
	// the auth-state adapter, so a retired-id eviction is
	// distinguishable from a sender-key state eviction —
	// the expected key is now 'retired-sender-key-ids:g0',
	// not the bare 'g0' this fixture originally asserted.
	assert.deepEqual(evicted, [{ kind: 'senderKey', key: 'retired-sender-key-ids:g0' }], 'the hook must be called with the evicted key')
})
