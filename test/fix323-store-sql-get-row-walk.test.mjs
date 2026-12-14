// fix323-store-sql-get-row-walk.test.mjs — Batch 3.0.23
// regression tests (group F1, store/auth):
// - HB-1004 add. 206: SqlKeyValueStore.get trusted the
//   rows.length claim — an array Proxy answering length 1
//   with a two-row iterator passed the one-row gate and its
//   first row was returned as the single answer. The row
//   count is now walked through the iterator (at most two
//   rows pulled), so a hidden second row takes the
//   corrupt-record verdict HB-1015 add. 7 names.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SqlKeyValueStore } from '../dist/esm/store/index.js'

const rejectsWithCode = async (promise, code) => {
	await assert.rejects(promise, (err) => {
		assert.ok(!(err instanceof TypeError), `expected a structured error, got raw TypeError: ${err.message}`)
		assert.equal(err.code, code)
		return true
	})
}

const clientAnswering = (rows) => ({
	execute: async () => undefined,
	query: async () => rows
})

test('HB-1004 add.206: a second row hidden behind a length-1 claim refuses as corrupt', async () => {
	const hidden = [{ k: 'k', v: 'first' }, { k: 'k', v: 'second' }]
	// The ledger probe's shape: length claims 1 while the
	// iterator yields both rows (the stock array iterator
	// would honour the length claim, so the trap supplies
	// its own).
	const lying = new Proxy(hidden, {
		get(target, prop, receiver) {
			if (prop === 'length') return 1
			if (prop === Symbol.iterator) {
				return function* () {
					yield* hidden
				}
			}

			return Reflect.get(target, prop, receiver)
		}
	})
	const store = new SqlKeyValueStore(clientAnswering(lying), 'sqlite')
	await rejectsWithCode(store.get('k'), 'auth-state/corrupt-record')
})

test('HB-1004 add.206: honest row counts keep their verdicts', async () => {
	const two = new SqlKeyValueStore(clientAnswering([{ k: 'k', v: 'a' }, { k: 'k', v: 'b' }]), 'sqlite')
	await rejectsWithCode(two.get('k'), 'auth-state/corrupt-record')

	const one = new SqlKeyValueStore(clientAnswering([{ k: 'k', v: 'only' }]), 'sqlite')
	assert.equal(await one.get('k'), 'only')

	const none = new SqlKeyValueStore(clientAnswering([]), 'sqlite')
	assert.equal(await none.get('k'), undefined)
})

test('HB-1004 add.206: the iterator is authoritative over the length claim', async () => {
	const rows = [{ k: 'k', v: 'claimed' }]
	const emptyIterator = new Proxy(rows, {
		get(target, prop, receiver) {
			if (prop === Symbol.iterator) {
				return function* () {}
			}

			return Reflect.get(target, prop, receiver)
		}
	})
	const store = new SqlKeyValueStore(clientAnswering(emptyIterator), 'sqlite')
	assert.equal(await store.get('k'), undefined, 'a walk yielding no rows answers absent, whatever length claims')
})

test('HB-1004 add.206: an unreadable row iterator refuses structured', async () => {
	const rows = [{ k: 'k', v: 'x' }]
	const throwing = new Proxy(rows, {
		get(target, prop, receiver) {
			if (prop === Symbol.iterator) {
				return function* () {
					yield { k: 'k', v: 'x' }
					throw new Error('host iterator failed')
				}
			}

			return Reflect.get(target, prop, receiver)
		}
	})
	const store = new SqlKeyValueStore(clientAnswering(throwing), 'sqlite')
	await rejectsWithCode(store.get('k'), 'auth-state/corrupt-record')
})
