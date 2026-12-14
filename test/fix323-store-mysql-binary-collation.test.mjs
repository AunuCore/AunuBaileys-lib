// fix323-store-mysql-binary-collation.test.mjs — Batch
// 3.0.23 regression tests (group F1, store/auth):
// - HB-1015 add. 24: the MySQL table DDL carried no
//   collation, so the server default case-insensitive
//   collation compared the primary key case-insensitively —
//   namespaces differing only in capitalization shared one
//   row and adopted each other's records. The DDL now pins
//   CHARACTER SET utf8mb4 COLLATE utf8mb4_bin, byte-exact
//   like every other backend. The fake client below applies
//   ci semantics unless the DDL it received asks for the
//   binary collation, mirroring a real server.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SqlKeyValueStore } from '../dist/esm/store/index.js'

const makeMysqlClient = () => {
	const rows = new Map()
	let binary = false
	const slot = (key) => (binary ? key : key.toLowerCase())
	const client = {
		ddl: undefined,
		execute: async (sql, params) => {
			if (sql.startsWith('CREATE TABLE')) {
				client.ddl = sql
				binary = sql.includes('utf8mb4_bin')
				return undefined
			}

			if (sql.startsWith('INSERT')) {
				const [key, value] = params
				const existing = rows.get(slot(key))
				rows.set(slot(key), { k: existing?.k ?? key, v: value })
				return undefined
			}

			if (sql.startsWith('DELETE')) {
				rows.delete(slot(params[0]))
				return undefined
			}

			return undefined
		},
		query: async (sql, params) => {
			if (sql.includes('WHERE k =')) {
				const row = rows.get(slot(params[0]))
				return row === undefined ? [] : [{ k: row.k, v: row.v }]
			}

			return [...rows.values()].map((row) => ({ k: row.k }))
		}
	}
	return client
}

test('HB-1015 add.24: the MySQL DDL pins the binary collation on the key column', async () => {
	const client = makeMysqlClient()
	const store = new SqlKeyValueStore(client, 'mysql')
	await store.set('k', 'v')
	assert.ok(client.ddl.includes('CHARACTER SET utf8mb4 COLLATE utf8mb4_bin'), `DDL carries the binary collation: ${client.ddl}`)
})

test('HB-1015 add.24: capitalization-variant namespaces keep separate records', async () => {
	const client = makeMysqlClient()
	const store = new SqlKeyValueStore(client, 'mysql')
	await store.set('Prod:creds', 'seven')
	await store.set('prod:creds', 'nine')
	assert.equal(await store.get('Prod:creds'), 'seven', 'the first namespace keeps its own record')
	assert.equal(await store.get('prod:creds'), 'nine')
	await store.delete('prod:creds')
	assert.equal(await store.get('Prod:creds'), 'seven', 'deleting one variant leaves the other intact')
})

test('HB-1015 add.24: other dialects keep their plain DDL', async () => {
	const client = makeMysqlClient()
	const store = new SqlKeyValueStore(client, 'sqlite')
	await store.set('k', 'v')
	assert.ok(!client.ddl.includes('COLLATE'), `sqlite DDL is unchanged: ${client.ddl}`)
	assert.equal(await store.get('k'), 'v')
})
