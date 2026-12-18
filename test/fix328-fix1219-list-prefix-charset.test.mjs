// fix328-fix1219 — HB-1015 addendum 39: checkListPrefix
// judged type and length only, so a NUL/lone-surrogate/
// space prefix resolved (empty) while get() refused the
// same spelling, and the NUL rode verbatim into the Mongo
// filter and the SQL LIKE parameter. The prefix now
// carries the key alphabet. Trials fail without the fix;
// controls pin the empty and ordinary prefixes.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MemoryAuthKeyValueStore, MongoKeyValueStore, SqlKeyValueStore } from '../dist/esm/store/auth-state.js'

test('fix1219: list refuses the spellings get refuses', async () => {
	const mem = new MemoryAuthKeyValueStore()
	await assert.rejects(() => mem.get('\ud800'), (err) => err.code === 'auth-state/invalid-key')
	for (const prefix of ['\ud800', 'a b', 'a\u0000b']) {
		await assert.rejects(() => mem.list(prefix), (err) => err.code === 'auth-state/invalid-key')
	}
})

test('fix1219: a NUL prefix never reaches the Mongo filter or the SQL parameter', async () => {
	let mongoCalled = false
	const coll = {
		findOne: async () => null,
		updateOne: async () => ({ acknowledged: true, matchedCount: 0, upsertedCount: 1 }),
		deleteOne: async () => ({ acknowledged: true, deletedCount: 0 }),
		find: () => { mongoCalled = true; return { toArray: async () => [] } }
	}
	await assert.rejects(() => new MongoKeyValueStore(coll, 1000).list('a\u0000b'), (err) => err.code === 'auth-state/invalid-key')
	assert.equal(mongoCalled, false)

	let sqlCalled = false
	const sqlClient = { execute: async () => {}, query: async () => { sqlCalled = true; return [] } }
	await assert.rejects(() => new SqlKeyValueStore(sqlClient, 'postgres', 'auth_state', 1000).list('a\u0000b'), (err) => err.code === 'auth-state/invalid-key')
	assert.equal(sqlCalled, false)
})

test('fix1219 control: empty and ordinary prefixes list as before', async () => {
	const mem = new MemoryAuthKeyValueStore()
	await mem.set('alpha', '1')
	await mem.set('beta', '2')
	assert.deepEqual((await mem.list('')).sort(), ['alpha', 'beta'])
	assert.deepEqual(await mem.list('alp'), ['alpha'])
})
