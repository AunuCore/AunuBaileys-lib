// fix2156 (HB-1015 addendum 116): a Mongo document or SQL
// row carrying a lawful value beside a definitive field
// returned that value as a stored fact, though the backend
// declared the read failed. Both gets now refuse
// corrupt-record. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MongoKeyValueStore, SqlKeyValueStore } from '../dist/esm/store/auth-state.js'

const mongoWithDoc = (doc) =>
	new MongoKeyValueStore({
		findOne: async () => doc,
		updateOne: async () => ({ acknowledged: true, matchedCount: 1 }),
		deleteOne: async () => ({ acknowledged: true, deletedCount: 1 }),
		find: () => ({ toArray: async () => [] })
	})

const sqlWithRows = (rows) =>
	new SqlKeyValueStore({ execute: async () => undefined, query: async () => rows }, 'sqlite')

test('fix2156 control: lawful Mongo/SQL gets still return the stored value', async () => {
	assert.equal(await mongoWithDoc({ _id: 'k1', value: 'stored' }).get('k1'), 'stored')
	assert.equal(await mongoWithDoc({ _id: 'k1', value: 'stored', error: '' }).get('k1'), 'stored')
	assert.equal(await sqlWithRows([{ k: 'k1', v: 'stored' }]).get('k1'), 'stored')
})

test('fix2156: a definitive field beside a Mongo document value refuses corrupt-record', async () => {
	for (const doc of [
		{ _id: 'k1', value: 'stored', error: 'read refused' },
		{ _id: 'k1', value: 'stored', acknowledged: false }
	]) {
		await assert.rejects(mongoWithDoc(doc).get('k1'), (err) => err && err.code === 'auth-state/corrupt-record')
	}
})

test('fix2156: a definitive field beside a SQL row value refuses corrupt-record', async () => {
	for (const row of [
		{ k: 'k1', v: 'stored', error: 'read refused' },
		{ k: 'k1', v: 'stored', acknowledged: false }
	]) {
		await assert.rejects(sqlWithRows([row]).get('k1'), (err) => err && err.code === 'auth-state/corrupt-record')
	}
})

test('fix2156 contrast: a value-less definitive document/row already refused corrupt-record', async () => {
	await assert.rejects(
		mongoWithDoc({ error: 'read refused' }).get('k1'),
		(err) => err && err.code === 'auth-state/corrupt-record'
	)
	await assert.rejects(
		sqlWithRows([{ k: 'k1', error: 'read refused' }]).get('k1'),
		(err) => err && err.code === 'auth-state/corrupt-record'
	)
})

test('fix2156: a throwing error getter on a Mongo document refuses instead of escaping raw', async () => {
	const doc = { _id: 'k1', value: 'stored' }
	Object.defineProperty(doc, 'error', {
		get() {
			throw new Error('getter boom')
		}
	})
	await assert.rejects(mongoWithDoc(doc).get('k1'), (err) => err && err.code === 'auth-state/corrupt-record')
})
