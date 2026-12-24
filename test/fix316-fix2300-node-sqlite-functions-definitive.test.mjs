// fix2300 (HB-1015 addendum 135): lawful node:sqlite
// functions (prepare/run/all) carrying a definitive
// refusal field were accepted and used, though the
// function declared itself failed; the non-function
// material was already judged (fix2244). Each function is
// now judged with the same config/invalid-sql-client
// verdict an error-only database already took. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeNodeSqliteClient } from '../dist/esm/store/auth-state.js'

const lawfulDatabase = () => ({
	prepare: () => ({
		run: () => ({ changes: 1 }),
		all: () => [{ k: 'k1', v: 'v6' }]
	}),
	close: () => {}
})

const isInvalidSqlClient = (err) => err && err.code === 'config/invalid-sql-client'

test('fix2300 control: lawful functions with empty error spellings still serve', async () => {
	const database = lawfulDatabase()
	const innerPrepare = database.prepare
	database.prepare = (sql) => {
		const statement = innerPrepare(sql)
		statement.run.error = ''
		statement.all.acknowledged = true
		return statement
	}
	database.prepare.error = 0
	const client = makeNodeSqliteClient(database)
	assert.deepEqual(await client.query('SELECT k, v FROM t', []), [{ k: 'k1', v: 'v6' }])
	assert.deepEqual(await client.execute('DELETE FROM t', []), { changes: 1 })
})

test('fix2300: a definitive field on prepare refuses invalid-sql-client', () => {
	for (const extra of [{ error: 'prepare refused' }, { acknowledged: false }]) {
		const database = lawfulDatabase()
		Object.assign(database.prepare, extra)
		assert.throws(() => makeNodeSqliteClient(database), isInvalidSqlClient)
	}
})

test('fix2300: a definitive field on run or all refuses invalid-sql-client', async () => {
	for (const name of ['run', 'all']) {
		for (const extra of [{ error: 'statement refused' }, { acknowledged: false }]) {
			const database = lawfulDatabase()
			const innerPrepare = database.prepare
			database.prepare = (sql) => {
				const statement = innerPrepare(sql)
				Object.assign(statement[name], extra)
				return statement
			}
			const client = makeNodeSqliteClient(database)
			await assert.rejects(client.query('SELECT k, v FROM t', []), isInvalidSqlClient)
			await assert.rejects(client.execute('DELETE FROM t', []), isInvalidSqlClient)
		}
	}
})

test('fix2300 contrast: an error-only database already refused invalid-sql-client', () => {
	assert.throws(() => makeNodeSqliteClient({ error: 'db refused' }), isInvalidSqlClient)
})

test('fix2300: a throwing error getter on prepare refuses instead of escaping raw', () => {
	const database = lawfulDatabase()
	Object.defineProperty(database.prepare, 'error', {
		get() {
			throw new Error('getter boom')
		}
	})
	assert.throws(() => makeNodeSqliteClient(database), isInvalidSqlClient)
})
