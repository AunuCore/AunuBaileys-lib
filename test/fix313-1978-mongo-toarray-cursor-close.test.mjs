// fix313-1978-mongo-toarray-cursor-close.test.mjs — HB-676
// addendum 202 (batch 3.1.3 item 308): the Mongo toArray
// branch of list()/listForTrim() never closed its cursor —
// on success, on a rejecting toArray, or on a judge refusal
// mid-walk. Both branches now close in a finally, like the
// next branch always did.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MongoKeyValueStore } from '../dist/esm/store/auth-state.js'

const storeWithCursor = (cursor) =>
	new MongoKeyValueStore({
		findOne: async () => null,
		updateOne: async () => ({ acknowledged: true, matchedCount: 1, modifiedCount: 1, upsertedCount: 0 }),
		deleteOne: async () => ({ acknowledged: true, deletedCount: 1 }),
		find: () => cursor
	})

test('list() closes a toArray cursor on success', async () => {
	let closed = 0
	const store = storeWithCursor({
		toArray: async () => [{ _id: 'session:a' }],
		close: async () => {
			closed += 1
		}
	})
	assert.deepEqual(await store.list('session:'), ['session:a'])
	assert.equal(closed, 1)
})

test('list() closes a toArray cursor when toArray rejects', async () => {
	let closed = 0
	const store = storeWithCursor({
		toArray: async () => {
			throw new Error('cursor died')
		},
		close: async () => {
			closed += 1
		}
	})
	await assert.rejects(store.list('session:'), (err) => err && err.code === 'auth-state/backend-failed')
	assert.equal(closed, 1)
})

test('list() closes a toArray cursor when the document judge refuses', async () => {
	let closed = 0
	const hostile = {}
	Object.defineProperty(hostile, '_id', {
		get() {
			throw new Error('id boom')
		}
	})
	const store = storeWithCursor({
		toArray: async () => [hostile],
		close: async () => {
			closed += 1
		}
	})
	await assert.rejects(store.list('session:'), (err) => err && err.code === 'auth-state/corrupt-record')
	assert.equal(closed, 1)
})

test('listForTrim() closes a toArray cursor on success and on rejection', async () => {
	let closed = 0
	const ok = storeWithCursor({
		toArray: async () => [{ _id: 'session:a' }],
		close: async () => {
			closed += 1
		}
	})
	const trim = await ok.listForTrim('session:', () => true)
	assert.deepEqual(trim.keys, ['session:a'])
	assert.equal(closed, 1)

	const failing = storeWithCursor({
		toArray: async () => {
			throw new Error('cursor died')
		},
		close: async () => {
			closed += 1
		}
	})
	await assert.rejects(failing.listForTrim('session:', () => true), (err) => err && err.code === 'auth-state/backend-failed')
	assert.equal(closed, 2)
})

test('control: the next branch still closes exactly once', async () => {
	let closed = 0
	let stepped = false
	const store = storeWithCursor({
		toArray: async () => [],
		next: async () => {
			if (stepped) {
				return null
			}
			stepped = true
			return { _id: 'session:a' }
		},
		close: async () => {
			closed += 1
		}
	})
	assert.deepEqual(await store.list('session:'), ['session:a'])
	assert.equal(closed, 1)
})
