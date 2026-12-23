// fix1872 (HB-1015 addendum 58): the node:sqlite adapter
// discarded statement.run()'s answer, so execute always
// resolved void and SqlKeyValueStore's ack judgement never
// saw a refused write. The run() answer now forwards as
// the execute ack; a driver result object stays lawful.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeNodeSqliteClient, SqlKeyValueStore } from '../dist/esm/store/auth-state.js'

const fakeDatabase = (runAnswer, rows = new Map()) => ({
	prepare(sql) {
		return {
			run(...params) {
				if (typeof runAnswer === 'function') return runAnswer(sql, params)
				return runAnswer
			},
			all(...params) {
				return rows.has(params[0]) ? [{ k: params[0], v: rows.get(params[0]) }] : []
			}
		}
	},
	close() {}
})

for (const ack of [false, null]) {
	test(`fix1872: a run() answer of ${String(ack)} refuses set write-failed`, async () => {
		const store = new SqlKeyValueStore(
			makeNodeSqliteClient(fakeDatabase((sql) => (sql.startsWith('CREATE TABLE') ? { changes: 0 } : ack))),
			'sqlite'
		)
		await assert.rejects(store.set('k1', 'v1'), (err) => err.code === 'auth-state/write-failed')
		assert.equal(await store.get('k1'), undefined)
	})
}

test('fix1872 control: a driver result object stores and loads', async () => {
	const rows = new Map()
	const store = new SqlKeyValueStore(
		makeNodeSqliteClient(
			fakeDatabase((sql, params) => {
				if (sql.startsWith('INSERT')) rows.set(params[0], params[1])
				if (sql.startsWith('DELETE')) rows.delete(params[0])
				return { changes: 1 }
			}, rows)
		),
		'sqlite'
	)
	await store.set('k1', 'v1')
	assert.equal(await store.get('k1'), 'v1')
	await store.delete('k1')
	assert.equal(await store.get('k1'), undefined)
})
