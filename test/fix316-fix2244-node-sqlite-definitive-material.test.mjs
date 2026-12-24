// fix2244 (HB-1015 addendum 128): lawful node:sqlite
// material — the database handle, a prepared statement, the
// rows array, a row — carrying a definitive refusal field
// still returned the stored value; the row's field was even
// stripped by the {k, v} mapping before any judgement saw
// it. Each piece is now judged in the adapter with the same
// config/invalid-sql-client verdict an error-only database
// already took. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeNodeSqliteClient } from '../dist/esm/store/auth-state.js'

const lawfulDatabase = ({ databaseExtra = {}, statementExtra = {}, rows = [{ k: 'k1', v: 'v6' }] } = {}) => ({
	prepare: () => ({
		run: () => ({ changes: 1 }),
		all: () => rows,
		...statementExtra
	}),
	close: () => {},
	...databaseExtra
})

const isInvalidSqlClient = (err) => err && err.code === 'config/invalid-sql-client'

test('fix2244 control: lawful database material still returns the stored row', async () => {
	const client = makeNodeSqliteClient(
		lawfulDatabase({ databaseExtra: { acknowledged: true, error: '' }, statementExtra: { error: '' } })
	)
	assert.deepEqual(await client.query('SELECT k, v FROM t', []), [{ k: 'k1', v: 'v6' }])
})

test('fix2244: a definitive field on the database refuses invalid-sql-client', () => {
	assert.throws(() => makeNodeSqliteClient(lawfulDatabase({ databaseExtra: { acknowledged: false } })), isInvalidSqlClient)
	assert.throws(() => makeNodeSqliteClient(lawfulDatabase({ databaseExtra: { error: 'db refused' } })), isInvalidSqlClient)
})

test('fix2244: a definitive field on the statement refuses invalid-sql-client', async () => {
	const byError = makeNodeSqliteClient(lawfulDatabase({ statementExtra: { error: 'statement refused' } }))
	await assert.rejects(byError.query('SELECT k, v FROM t', []), isInvalidSqlClient)
	const byAck = makeNodeSqliteClient(lawfulDatabase({ statementExtra: { acknowledged: false } }))
	await assert.rejects(byAck.execute('DELETE FROM t', []), isInvalidSqlClient)
})

test('fix2244: a definitive field on the rows array refuses invalid-sql-client', async () => {
	const rows = [{ k: 'k1', v: 'v6' }]
	rows.error = 'rows refused'
	const client = makeNodeSqliteClient(lawfulDatabase({ rows }))
	await assert.rejects(client.query('SELECT k, v FROM t', []), isInvalidSqlClient)
})

test('fix2244: a definitive field on a row refuses invalid-sql-client before mapping strips it', async () => {
	const byError = makeNodeSqliteClient(lawfulDatabase({ rows: [{ k: 'k1', v: 'v6', error: 'row refused' }] }))
	await assert.rejects(byError.query('SELECT k, v FROM t', []), isInvalidSqlClient)
	const byAck = makeNodeSqliteClient(lawfulDatabase({ rows: [{ k: 'k1', v: 'v6', acknowledged: false }] }))
	await assert.rejects(byAck.query('SELECT k, v FROM t', []), isInvalidSqlClient)
})

test('fix2244 contrast: an error-only database already refused invalid-sql-client', () => {
	assert.throws(() => makeNodeSqliteClient({ error: 'db refused' }), isInvalidSqlClient)
	assert.throws(() => makeNodeSqliteClient({}), isInvalidSqlClient)
})

test('fix2244: a throwing error getter on the database or a row refuses instead of escaping raw', async () => {
	const database = lawfulDatabase()
	Object.defineProperty(database, 'error', {
		get() {
			throw new Error('getter boom')
		}
	})
	assert.throws(() => makeNodeSqliteClient(database), isInvalidSqlClient)

	const row = { k: 'k1', v: 'v6' }
	Object.defineProperty(row, 'error', {
		get() {
			throw new Error('getter boom')
		}
	})
	const client = makeNodeSqliteClient(lawfulDatabase({ rows: [row] }))
	await assert.rejects(client.query('SELECT k, v FROM t', []), isInvalidSqlClient)
})
