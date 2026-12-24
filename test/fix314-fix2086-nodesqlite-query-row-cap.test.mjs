// fix2086 (HB-982 addendum 244): makeNodeSqliteClient.query
// mapped however many rows the host answered into a second
// whole copy, ahead of the store's own walk cap. A row answer
// past the list walk cap plus its sentinel row now refuses
// config/invalid-sql-client before any copy is built.
// Fully offline: a fake statement handle, no real database.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeNodeSqliteClient } from '../dist/esm/store/auth-state.js'

const clientAnswering = (rows) =>
	makeNodeSqliteClient({
		prepare: () => ({
			run: () => ({ changes: 1 }),
			all: () => rows
		})
	})

test('fix2086: a two-million-row answer refuses instead of mapping a copy', async () => {
	const row = { k: 'k', v: 'v' }
	const client = clientAnswering(new Array(2_000_000).fill(row))
	await assert.rejects(
		() => client.query('SELECT k, v FROM t', []),
		(err) => err && err.code === 'config/invalid-sql-client'
	)
})

test('fix2086 control: an ordinary row answer maps verbatim', async () => {
	const client = clientAnswering([
		{ k: 'a', v: '1' },
		{ k: 'b', v: '2' }
	])
	assert.deepEqual(await client.query('SELECT k, v FROM t', []), [
		{ k: 'a', v: '1' },
		{ k: 'b', v: '2' }
	])
})
