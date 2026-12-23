// fix313-1958-sql-table-dialect-echo-cap.test.mjs — HB-982
// addendum 219 (batch 3.1.3 item 288): the rejected SQL
// table/dialect rode whole into the ConfigError context (a
// 100.000-character value in every log line). Both echoes now
// pass through echoRejectedValue like every other rejected
// value in the file.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SqlKeyValueStore } from '../dist/esm/store/auth-state.js'

const client = {
	execute: async () => undefined,
	query: async () => []
}

const contextStringLengths = (err) =>
	Object.values(err.context ?? {})
		.filter((value) => typeof value === 'string')
		.map((value) => value.length)

test('a giant rejected table is echoed capped', () => {
	assert.throws(
		() => new SqlKeyValueStore(client, 'sqlite', 'x'.repeat(100_000)),
		(err) => {
			assert.equal(err.code, 'config/invalid-table')
			assert.ok(contextStringLengths(err).every((length) => length <= 512), JSON.stringify(contextStringLengths(err)))
			return true
		}
	)
})

test('a giant rejected dialect is echoed capped', () => {
	assert.throws(
		() => new SqlKeyValueStore(client, 'y'.repeat(100_000)),
		(err) => {
			assert.equal(err.code, 'config/invalid-dialect')
			assert.ok(contextStringLengths(err).every((length) => length <= 512), JSON.stringify(contextStringLengths(err)))
			return true
		}
	)
})

test('control: a lawful table and dialect construct', () => {
	const store = new SqlKeyValueStore(client, 'postgres', 'auth_state')
	assert.ok(store)
})
