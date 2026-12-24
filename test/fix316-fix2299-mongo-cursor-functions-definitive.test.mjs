// fix2299 (HB-1015 addendum 134): lawful Mongo cursor
// functions (toArray/next/close) carrying a definitive
// refusal field were accepted on both the list and
// listForTrim walks, though the function declared itself
// failed; the cursor record was already judged (fix2192),
// its functions were not. Each pinned function is now
// judged with the same auth-state/corrupt-record verdict
// an error-only cursor already took. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MongoKeyValueStore } from '../dist/esm/store/auth-state.js'

const corrupt = (err) => err && err.code === 'auth-state/corrupt-record'

const storeWithCursor = (cursor) =>
	new MongoKeyValueStore({
		findOne: async () => null,
		updateOne: async () => ({ acknowledged: true, matchedCount: 1 }),
		deleteOne: async () => ({ acknowledged: true, deletedCount: 1 }),
		find: () => cursor
	})

const lawfulCursor = (closed) => {
	let stepped = false
	return {
		next: async () => {
			if (stepped) return null
			stepped = true
			return { _id: 'k1' }
		},
		toArray: async () => [{ _id: 'k1' }],
		close: async () => {
			closed.count += 1
		}
	}
}

test('fix2299 control: lawful cursor functions with empty error spellings still list and trim-list', async () => {
	const closed = { count: 0 }
	const cursor = lawfulCursor(closed)
	for (const name of ['next', 'toArray', 'close']) {
		cursor[name].error = ''
		cursor[name].acknowledged = true
	}
	assert.deepEqual(await storeWithCursor(cursor).list(''), ['k1'])
	const trimCursor = lawfulCursor(closed)
	assert.deepEqual((await storeWithCursor(trimCursor).listForTrim('', () => true)).keys, ['k1'])
})

test('fix2299: a definitive field on any cursor function refuses corrupt-record on both walks', async () => {
	for (const name of ['next', 'toArray', 'close']) {
		for (const extra of [{ error: 'cursor refused' }, { acknowledged: false }]) {
			const listCursor = lawfulCursor({ count: 0 })
			Object.assign(listCursor[name], extra)
			await assert.rejects(storeWithCursor(listCursor).list(''), corrupt)

			const trimCursor = lawfulCursor({ count: 0 })
			Object.assign(trimCursor[name], extra)
			await assert.rejects(storeWithCursor(trimCursor).listForTrim('', () => true), corrupt)
		}
	}
})

test('fix2299: a toArray-only cursor function carrying a definitive field refuses corrupt-record', async () => {
	const toArray = Object.assign(async () => [{ _id: 'k1' }], { error: 'cursor refused' })
	await assert.rejects(storeWithCursor({ toArray }).list(''), corrupt)
	await assert.rejects(storeWithCursor({ toArray }).listForTrim('', () => true), corrupt)
})

test('fix2299 contrast: an error-only cursor already refused corrupt-record', async () => {
	await assert.rejects(storeWithCursor({ error: 'cursor refused' }).list(''), corrupt)
	await assert.rejects(storeWithCursor({ error: 'cursor refused' }).listForTrim('', () => true), corrupt)
})

test('fix2299: a throwing error getter on a cursor function refuses instead of escaping raw', async () => {
	const cursor = lawfulCursor({ count: 0 })
	Object.defineProperty(cursor.next, 'error', {
		get() {
			throw new Error('getter boom')
		}
	})
	await assert.rejects(storeWithCursor(cursor).list(''), corrupt)
})
