// fix2192 (HB-1015 addendum 121): the bundled backends
// returned fresh key arrays, so the host-list judgement
// (fix2191) never reached a definitive field riding on a
// driver/client answer — SQL rows, Mongo cursor/documents,
// Redis KEYS/SCAN answers and batches, object-storage
// lists — and enumeration/trim/clearAll trusted answers
// their owners declared failed. Every arm now refuses
// corrupt-record. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	MongoKeyValueStore,
	ObjectStorageKeyValueStore,
	RedisKeyValueStore,
	SqlKeyValueStore
} from '../dist/esm/store/auth-state.js'

const corrupt = (err) => err && err.code === 'auth-state/corrupt-record'

// ---- SQL -----------------------------------------------------------------

const sqlWithRows = (rows) =>
	new SqlKeyValueStore({ execute: async () => undefined, query: async () => rows }, 'sqlite')

test('fix2192 control: lawful SQL answers still get, list and trim-list', async () => {
	assert.equal(await sqlWithRows([{ k: 'k1', v: 'stored' }]).get('k1'), 'stored')
	assert.deepEqual(await sqlWithRows([{ k: 'a' }, { k: 'b' }]).list(''), ['a', 'b'])
	const trim = await sqlWithRows([{ k: 'a' }]).listForTrim('', () => true)
	assert.deepEqual(trim.keys, ['a'])
	assert.equal(trim.acceptedTotal, 1)
})

test('fix2192: a definitive field on a SQL rows array or selected row refuses corrupt-record', async () => {
	await assert.rejects(
		sqlWithRows(Object.assign([{ k: 'k1', v: 'stored' }], { error: 'query refused' })).get('k1'),
		corrupt
	)
	await assert.rejects(
		sqlWithRows(Object.assign([{ k: 'a' }, { k: 'b' }], { error: 'query refused' })).list(''),
		corrupt
	)
	await assert.rejects(sqlWithRows([{ k: 'a', error: 'query refused' }, { k: 'b' }]).list(''), corrupt)
	await assert.rejects(
		sqlWithRows(Object.assign([{ k: 'a' }], { acknowledged: false })).listForTrim('', () => true),
		corrupt
	)
	await assert.rejects(
		sqlWithRows([{ k: 'a', acknowledged: false }]).listForTrim('', () => true),
		corrupt
	)
})

// ---- Mongo ---------------------------------------------------------------

const mongoWithCursor = (cursor) =>
	new MongoKeyValueStore({
		findOne: async () => null,
		updateOne: async () => ({ acknowledged: true, matchedCount: 1 }),
		deleteOne: async () => ({ acknowledged: true, deletedCount: 1 }),
		find: () => cursor
	})

const docsCursor = (docs) => ({ toArray: async () => docs })

test('fix2192 control: lawful Mongo cursors still list and trim-list', async () => {
	assert.deepEqual(await mongoWithCursor(docsCursor([{ _id: 'a' }, { _id: 'b' }])).list(''), ['a', 'b'])
	const trim = await mongoWithCursor(docsCursor([{ _id: 'a' }])).listForTrim('', () => true)
	assert.deepEqual(trim.keys, ['a'])
	assert.equal(trim.acceptedTotal, 1)
})

test('fix2192: a definitive field on a Mongo cursor, documents array or selected document refuses', async () => {
	const stepping = (extra) => {
		let stepped = false
		return {
			next: async () => {
				if (stepped) return null
				stepped = true
				return { _id: 'a' }
			},
			close: async () => undefined,
			toArray: async () => [{ _id: 'a' }],
			...extra
		}
	}
	await assert.rejects(mongoWithCursor(stepping({ error: 'find refused' })).list(''), corrupt)
	await assert.rejects(mongoWithCursor(stepping({ acknowledged: false })).listForTrim('', () => true), corrupt)
	await assert.rejects(
		mongoWithCursor(docsCursor(Object.assign([{ _id: 'a' }], { error: 'find refused' }))).list(''),
		corrupt
	)
	await assert.rejects(
		mongoWithCursor(docsCursor(Object.assign([{ _id: 'a' }], { error: 'find refused' }))).listForTrim('', () => true),
		corrupt
	)
	await assert.rejects(mongoWithCursor(docsCursor([{ _id: 'a', error: 'find refused' }])).list(''), corrupt)
	await assert.rejects(mongoWithCursor(docsCursor([{ _id: 'a', acknowledged: false }])).list(''), corrupt)
	await assert.rejects(
		mongoWithCursor(docsCursor([{ _id: 'a', error: 'find refused' }])).listForTrim('', () => true),
		corrupt
	)
})

// ---- Redis ---------------------------------------------------------------

const redisWith = (overrides) =>
	new RedisKeyValueStore(
		{
			get: async () => null,
			set: async () => 'OK',
			del: async () => 1,
			keys: async () => ['auth:a'],
			...overrides
		},
		'auth:'
	)

test('fix2192 control: lawful Redis KEYS/SCAN answers still list and trim-list', async () => {
	assert.deepEqual(await redisWith({}).list(''), ['a'])
	const scan = redisWith({ scan: async () => ['0', ['auth:a']] })
	assert.deepEqual(await scan.list(''), ['a'])
	const trim = await scan.listForTrim('', () => true)
	assert.deepEqual(trim.keys, ['a'])
})

test('fix2192: a definitive field on a Redis KEYS array refuses list and trim-list', async () => {
	const keys = async () => Object.assign(['auth:a'], { error: 'keys refused' })
	await assert.rejects(redisWith({ keys }).list(''), corrupt)
	await assert.rejects(redisWith({ keys }).listForTrim('', () => true), corrupt)
})

test('fix2192: a definitive field on a Redis SCAN answer array or batch array refuses both walks', async () => {
	const answerArray = redisWith({
		scan: async () => Object.assign(['0', ['auth:a']], { error: 'scan refused' })
	})
	await assert.rejects(answerArray.list(''), corrupt)
	await assert.rejects(answerArray.listForTrim('', () => true), corrupt)

	const batchArray = redisWith({
		scan: async () => ['0', Object.assign(['auth:a'], { error: 'scan refused' })]
	})
	await assert.rejects(batchArray.list(''), corrupt)
	await assert.rejects(batchArray.listForTrim('', () => true), corrupt)

	const recordBatch = redisWith({
		scan: async () => ({ cursor: '0', keys: Object.assign(['auth:a'], { acknowledged: false }) })
	})
	await assert.rejects(recordBatch.list(''), corrupt)
	await assert.rejects(recordBatch.listForTrim('', () => true), corrupt)
})

// ---- Object storage --------------------------------------------------------

const objectWithKeys = (keys) =>
	new ObjectStorageKeyValueStore({
		getObject: async () => undefined,
		putObject: async () => undefined,
		deleteObject: async () => undefined,
		listObjects: async () => keys
	})

test('fix2192 control: a lawful object-storage list still lists and trim-lists', async () => {
	assert.deepEqual(await objectWithKeys(['auth:a']).list(''), ['a'])
	const trim = await objectWithKeys(['auth:a']).listForTrim('', () => true)
	assert.deepEqual(trim.keys, ['a'])
	assert.equal(trim.acceptedTotal, 1)
})

test('fix2192: a definitive field on an object-storage list array refuses list and trim-list', async () => {
	await assert.rejects(objectWithKeys(Object.assign(['auth:a'], { error: 'list refused' })).list(''), corrupt)
	await assert.rejects(
		objectWithKeys(Object.assign(['auth:a'], { acknowledged: false })).listForTrim('', () => true),
		corrupt
	)
})
