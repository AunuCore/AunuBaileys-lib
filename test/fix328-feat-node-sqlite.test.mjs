// fix328-feat-node-sqlite — batch 3.0.28 feature
// allocation (upstream 7.2.4 delta): the built-in
// node:sqlite driver minor. makeNodeSqliteClient adapts
// a DatabaseSync handle to the SqlAuthClient the SQL
// auth-state store consumes, so the sqlite backend runs
// with no third-party package.

import assert from 'node:assert/strict'
import test from 'node:test'

// node:sqlite ships with Node >= 22.5; the library keeps
// no hard import (the handle is injected), so on older
// runtimes this end-to-end test skips instead of failing
// module resolution.
let DatabaseSync
try {
	;({ DatabaseSync } = await import('node:sqlite'))
} catch {
	DatabaseSync = undefined
}

import { makeNodeSqliteClient, useSqliteAuthState } from '../dist/esm/store/index.js'

test('feat: makeNodeSqliteClient drives the sqlite auth state end to end', { skip: DatabaseSync === undefined ? 'node:sqlite unavailable on this runtime' : false }, async () => {
	const database = new DatabaseSync(':memory:')
	try {
		const auth = useSqliteAuthState(makeNodeSqliteClient(database))
		await auth.store.set('probe-key', 'probe-value')
		assert.equal(await auth.store.get('probe-key'), 'probe-value')
		assert.deepEqual(await auth.store.list('probe-'), ['probe-key'])
		await auth.store.delete('probe-key')
		assert.equal(await auth.store.get('probe-key'), undefined)
		// A second auth state over the same database sees
		// the persisted rows (the driver really wrote).
		await auth.store.set('persisted', 'yes')
		const second = useSqliteAuthState(makeNodeSqliteClient(database))
		assert.equal(await second.store.get('persisted'), 'yes')
	} finally {
		database.close()
	}
})

test('feat: makeNodeSqliteClient refuses an unusable handle', () => {
	assert.throws(() => makeNodeSqliteClient(undefined), /DatabaseSync/)
	assert.throws(() => makeNodeSqliteClient({}), /DatabaseSync/)
})
