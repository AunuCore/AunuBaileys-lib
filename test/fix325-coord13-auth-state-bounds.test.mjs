// fix325-coord13-auth-state-bounds.test.mjs — COORD13 (batch 3.0.25)
//
// Item 386 (HB-725 addendum 7): enforceCap deleted the
//   whole excess in one save — a flooded collection ran
//   ~40k sequential backend gets/deletes inside the
//   triggering save. One trim now handles at most 1.000
//   victims; the remainder converges over later saves.
// Item 387 (HB-1015 addendum 36): enumeration used the
//   strict snapshot whose 50.000 raw-entry veto (counting
//   duplicates and foreign keys) wedged peerIdentityIds
//   and kin forever on a flooded namespace. Enumeration
//   now dedupes first and counts only accepted keys,
//   work-bounded by the trim walk.
// Item 388 (HB-982 addendum 144): SQL list() had no
//   LIMIT and Mongo list() toArray'd the whole match —
//   the walk cap bound only after full materialisation.
//   SQL now limits in the query; Mongo passes a limit
//   and iterates next()/close() cursors, stopping at
//   the walk bound.
// Item 389 (HB-631 addendum 13): a SingleFile write in
//   flight at dispose() renamed and resolved
//   successfully after teardown. The closed check now
//   lands after the lock and immediately before the
//   rename.
//
// Fully offline.

import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
	MemoryAuthKeyValueStore,
	MongoKeyValueStore,
	SingleFileKeyValueStore,
	SqlKeyValueStore,
	makeAuthStateFromStore
} from '../dist/esm/store/auth-state.js'

const hasCode = (code) => (err) => err && err.code === code

const pin = (fill) => {
	const bytes = Buffer.alloc(33, fill)
	bytes[0] = 0x05
	return new Uint8Array(bytes)
}
const pinB64 = (fill) => Buffer.from(pin(fill)).toString('base64')
const pad5 = (i) => String(i).padStart(5, '0')

// ---- item 386: per-save trim work cap -------------------------------------------

test('item 386 (HB-725 add. 7): one save trims at most 1.000 victims and converges over saves', async () => {
	const inner = new MemoryAuthKeyValueStore()
	for (let i = 0; i < 20_001; i += 1) {
		await inner.set(`default:peer-identity:peer${pad5(i)}`, pinB64(1))
	}

	let gets = 0
	let deletes = 0
	const counting = {
		get: async (key) => {
			if (key.includes(':peer-identity:')) {
				gets += 1
			}

			return inner.get(key)
		},
		set: (key, value) => inner.set(key, value),
		delete: async (key) => {
			if (key.includes(':peer-identity:')) {
				deletes += 1
			}

			return inner.delete(key)
		},
		list: (prefix) => inner.list(prefix)
	}
	const auth = makeAuthStateFromStore(counting)
	await auth.signalStore.savePeerIdentity('peer20001', pin(1))
	assert.equal(deletes, 1000, 'the first save deletes one capped batch, not the whole 10.002 excess')
	assert.ok(gets <= 1000, `victim reads are capped with the deletes, got ${gets}`)
	const remaining = (await inner.list('default:peer-identity:')).length
	assert.equal(remaining, 19_002)

	gets = 0
	deletes = 0
	await auth.signalStore.savePeerIdentity('peer20002', pin(1))
	assert.equal(deletes, 1000, 'the next save trims the next batch — the trim converges')
	assert.equal((await inner.list('default:peer-identity:')).length, 18_003)
	auth.dispose()
})

test('item 386 control: an excess under the batch cap trims whole in one save', async () => {
	const inner = new MemoryAuthKeyValueStore()
	for (let i = 0; i < 10_003; i += 1) {
		await inner.set(`default:peer-identity:peer${pad5(i)}`, pinB64(1))
	}

	const auth = makeAuthStateFromStore(inner)
	await auth.signalStore.savePeerIdentity('peer10003', pin(1))
	assert.equal((await inner.list('default:peer-identity:')).length, 10_000, 'a small excess still lands exactly on the cap')
	auth.dispose()
})

// ---- item 387: enumeration past the raw-entry veto --------------------------------

test('item 387 (HB-1015 add. 36): peerIdentityIds enumerates a namespace flooded past 50.000 keys', async () => {
	// Batch 3.0.27 (HB-982 add.159): the reference backend now
	// enforces the 50.000 entry ceiling on set, so the flood is
	// seeded through a raw Map-backed store — a foreign writer
	// past the ceiling, which is what this enumeration arm judges.
	const flooded = new Map()
	for (let i = 0; i < 50_001; i += 1) {
		flooded.set(`default:peer-identity:peer${pad5(i)}`, pinB64(1))
	}
	const inner = {
		get: async (key) => flooded.get(key),
		set: async (key, value) => flooded.set(key, value),
		delete: async (key) => flooded.delete(key),
		list: async (prefix) => [...flooded.keys()].filter((key) => key.startsWith(prefix))
	}

	const auth = makeAuthStateFromStore(inner)
	const ids = await auth.signalStore.peerIdentityIds()
	assert.equal(ids.length, 50_001)
	assert.ok(ids.includes('peer00000'))
	assert.ok(ids.includes('peer50000'))
	auth.dispose()
})

test('item 387 (HB-1015 add. 36): duplicate list entries do not count against enumeration', async () => {
	const inner = new MemoryAuthKeyValueStore()
	for (const id of ['peerA', 'peerB', 'peerC']) {
		await inner.set(`default:peer-identity:${id}`, pinB64(1))
	}

	const dupList = []
	for (let i = 0; i < 50_001; i += 1) {
		dupList.push(`default:peer-identity:${['peerA', 'peerB', 'peerC'][i % 3]}`)
	}

	const dupStore = {
		get: (key) => inner.get(key),
		set: (key, value) => inner.set(key, value),
		delete: (key) => inner.delete(key),
		list: async () => dupList
	}
	const auth = makeAuthStateFromStore(dupStore)
	const ids = await auth.signalStore.peerIdentityIds()
	assert.deepEqual([...ids].sort(), ['peerA', 'peerB', 'peerC'])
	auth.dispose()
})

test('item 387 control: a small namespace enumerates as before', async () => {
	const inner = new MemoryAuthKeyValueStore()
	await inner.set('default:peer-identity:peerA', pinB64(1))
	const auth = makeAuthStateFromStore(inner)
	assert.deepEqual(await auth.signalStore.peerIdentityIds(), ['peerA'])
	auth.dispose()
})

// ---- item 388: SQL LIMIT and Mongo cursor iteration --------------------------------

test('item 388 (HB-982 add. 144): SQL list bounds materialisation with LIMIT in the query', async () => {
	let materialised = 0
	let seenSql = ''
	const client = {
		execute: async () => {},
		query: async (sql) => {
			seenSql = sql
			if (sql.startsWith('SELECT k AS k, v')) {
				return []
			}

			// A conforming driver materialises at most the
			// LIMIT the query names, out of 1,2M matching rows.
			const limitMatch = /LIMIT (\d+)/.exec(sql)
			const rows = limitMatch ? Number(limitMatch[1]) : 1_200_000
			materialised = rows
			return Array.from({ length: rows }, (_, i) => ({ k: `default:peer-identity:peer${i}` }))
		}
	}
	const store = new SqlKeyValueStore(client, 'sqlite')
	await assert.rejects(() => store.list('default:'), hasCode('auth-state/corrupt-record'))
	assert.match(seenSql, /LIMIT 1000001/, 'the list query carries the walk bound plus one')
	assert.equal(materialised, 1_000_001, 'the driver materialised the bounded count, not the full 1,2M match')
})

test('item 388 control: SQL list returns a small key set as before', async () => {
	const client = {
		execute: async () => {},
		query: async (sql) =>
			sql.startsWith('SELECT k AS k, v') ? [] : [{ k: 'default:creds' }, { k: 'other:creds' }]
	}
	const store = new SqlKeyValueStore(client, 'sqlite')
	assert.deepEqual(await store.list('default:'), ['default:creds'])
})

test('item 388 (HB-982 add. 144): Mongo list iterates the cursor and never toArrays', async () => {
	let findOptions
	let closed = false
	let toArrayCalled = false
	const docs = [{ _id: 'default:creds' }, { _id: 'default:peer-identity:peerA' }, { _id: 'other:creds' }]
	const collection = {
		findOne: async () => null,
		updateOne: async () => ({ acknowledged: true, matchedCount: 0, upsertedCount: 1 }),
		deleteOne: async () => ({ acknowledged: true, deletedCount: 0 }),
		find: (filter, options) => {
			findOptions = options
			let index = 0
			return {
				next: async () => (index < docs.length ? docs[index++] : null),
				close: async () => {
					closed = true
				},
				toArray: async () => {
					toArrayCalled = true
					throw new Error('toArray materialised the whole match')
				}
			}
		}
	}
	const store = new MongoKeyValueStore(collection)
	const keys = await store.list('default:')
	assert.deepEqual([...keys].sort(), ['default:creds', 'default:peer-identity:peerA'])
	assert.equal(toArrayCalled, false, 'the stepping cursor is iterated, not materialised')
	assert.equal(closed, true, 'the cursor is closed after the walk')
	assert.equal(findOptions.limit, 1_000_001, 'the find carries the walk bound plus one as its limit')
})

test('item 388 (HB-982 add. 144): Mongo cursor iteration stops at the walk bound', async () => {
	let nextCalls = 0
	let closed = false
	const collection = {
		findOne: async () => null,
		updateOne: async () => ({ acknowledged: true, matchedCount: 0, upsertedCount: 1 }),
		deleteOne: async () => ({ acknowledged: true, deletedCount: 0 }),
		find: () => ({
			next: async () => {
				nextCalls += 1
				return { _id: `foreign${nextCalls}` }
			},
			close: async () => {
				closed = true
			},
			toArray: async () => {
				throw new Error('toArray materialised the whole match')
			}
		})
	}
	// The walk runs under two bounds: the count bound
	// (addendum 144, pinned here) and one absolute deadline
	// (addendum 52). At the default 60 s deadline the verdict
	// races CPU share — under starvation the deadline wins
	// before 1,000,001 instant steps complete (measured
	// ~13-16 us/step, ~16 s of CPU). A 300 s deadline makes
	// the count bound the binding constraint at any CPU
	// share; the deadline's own behaviour is addendum 52's
	// contract, not this test's.
	const store = new MongoKeyValueStore(collection, 300_000)
	await assert.rejects(() => store.list('default:'), hasCode('auth-state/corrupt-record'))
	assert.equal(nextCalls, 1_000_001, 'iteration stops one step past the walk bound')
	assert.equal(closed, true, 'the cursor is closed on the refusal path too')
})

test('item 388 control: a toArray-only Mongo cursor still lists', async () => {
	const collection = {
		findOne: async () => null,
		updateOne: async () => ({ acknowledged: true, matchedCount: 0, upsertedCount: 1 }),
		deleteOne: async () => ({ acknowledged: true, deletedCount: 0 }),
		find: () => ({
			toArray: async () => [{ _id: 'default:creds' }, { _id: 'other:creds' }]
		})
	}
	const store = new MongoKeyValueStore(collection)
	assert.deepEqual(await store.list('default:'), ['default:creds'])
})

// ---- item 389: SingleFile in-flight write vs dispose --------------------------------

test('item 389 (HB-631 add. 13): a write in flight at dispose does not land', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'coord13-singlefile-'))
	const path = join(dir, 'auth.json')
	const entries = {}
	for (let i = 0; i < 2000; i += 1) {
		entries[`seed${pad5(i)}`] = 'x'.repeat(16_384)
	}

	writeFileSync(path, JSON.stringify({ version: 1, entries }))
	const store = new SingleFileKeyValueStore(path)
	const pending = store.set('k9', 'v9').then(
		() => 'resolved',
		(err) => err
	)
	// Poll for the write's temp file: dispose lands while
	// the payload is being written and synced, before the
	// rename.
	let sawTemp = false
	for (let i = 0; i < 5000 && !sawTemp; i += 1) {
		sawTemp = readdirSync(dir).some((name) => name.includes('.tmp-'))
		if (!sawTemp) {
			await new Promise((resolve) => setTimeout(resolve, 1))
		}
	}

	assert.equal(sawTemp, true, 'the write must reach its temp file for the window to be deterministic')
	store.dispose()
	const outcome = await pending
	assert.ok(hasCode('auth-state/closed')(outcome), `expected auth-state/closed, got ${outcome}`)
	const fresh = new SingleFileKeyValueStore(path)
	assert.equal(await fresh.get('k9'), undefined, 'the disposed write never landed')
	fresh.dispose()
})

test('item 389 control: a write completing before dispose lands', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'coord13-singlefile-'))
	const path = join(dir, 'auth.json')
	const store = new SingleFileKeyValueStore(path)
	await store.set('k1', 'v1')
	store.dispose()
	const fresh = new SingleFileKeyValueStore(path)
	assert.equal(await fresh.get('k1'), 'v1')
	fresh.dispose()
})
