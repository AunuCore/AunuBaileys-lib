// fix1406 (HB-1004 addendum 351): makeNodeSqliteClient read
// database.prepare, statement.run/all and the result rows
// unguarded, and judged prepare on typeof alone — a revoked
// or getter-throwing database/statement/rows shape escaped
// as a raw TypeError. The reads are now guarded with the
// config/invalid-sql-client verdict, and a revoked prepare
// is refused at construction.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeNodeSqliteClient, useSqliteAuthState } from '../dist/esm/store/index.js'

let DatabaseSync
try {
	;({ DatabaseSync } = await import('node:sqlite'))
} catch {
	DatabaseSync = undefined
}

const revoked = (target) => {
	const revocable = Proxy.revocable(target, {})
	revocable.revoke()
	return revocable.proxy
}

const hasCode = (code) => (err) => err?.code === code

test('fix1406: hostile database shapes refuse with invalid-sql-client', async () => {
	const throwingGetter = {}
	Object.defineProperty(throwingGetter, 'prepare', {
		enumerable: true,
		get() {
			throw new Error('hostile')
		}
	})
	assert.throws(() => makeNodeSqliteClient(throwingGetter), hasCode('config/invalid-sql-client'))
	assert.throws(() => makeNodeSqliteClient({ prepare: revoked(() => {}) }), hasCode('config/invalid-sql-client'))
	assert.throws(() => makeNodeSqliteClient(revoked({})), hasCode('config/invalid-sql-client'))

	const deadStatement = makeNodeSqliteClient({ prepare: () => ({ run: revoked(() => {}), all: revoked(() => {}) }) })
	await assert.rejects(deadStatement.execute('INSERT INTO t VALUES (?)', [1]), hasCode('config/invalid-sql-client'))
	await assert.rejects(deadStatement.query('SELECT k, v FROM t', []), hasCode('config/invalid-sql-client'))

	const deadRows = makeNodeSqliteClient({ prepare: () => ({ run: () => {}, all: () => revoked([]) }) })
	await assert.rejects(deadRows.query('SELECT k, v FROM t', []), hasCode('config/invalid-sql-client'))

	const unreadableRow = {}
	Object.defineProperty(unreadableRow, 'k', {
		enumerable: true,
		get() {
			throw new Error('hostile')
		}
	})
	const hostileRows = makeNodeSqliteClient({ prepare: () => ({ run: () => {}, all: () => [unreadableRow] }) })
	await assert.rejects(hostileRows.query('SELECT k, v FROM t', []), hasCode('config/invalid-sql-client'))
})

test('fix1406 control: a real node:sqlite database still drives the auth state', { skip: DatabaseSync === undefined ? 'node:sqlite unavailable on this runtime' : false }, async () => {
	const database = new DatabaseSync(':memory:')
	try {
		const auth = useSqliteAuthState(makeNodeSqliteClient(database))
		await auth.signalStore.saveRegistrationId(42)
		assert.equal(await auth.signalStore.loadRegistrationId(), 42)
		await auth.dispose()
	} finally {
		database.close()
	}
})
