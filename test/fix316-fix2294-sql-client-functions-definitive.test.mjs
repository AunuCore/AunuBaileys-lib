// fix2294 (HB-1015 addendum 131): a lawful SqlAuthClient
// whose execute/query functions carried a definitive
// refusal field was accepted and served reads/writes,
// though the function declared itself failed; the client
// object was already judged (fix2240), its functions were
// not. Each function is now judged in the snapshot with
// the same config/invalid-sql-client verdict a non-function
// already took. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SqlKeyValueStore } from '../dist/esm/store/auth-state.js'

const lawfulClient = () => ({
	execute: async () => undefined,
	query: async () => [{ k: 'k1', v: 'v2' }]
})

const throwsInvalidClient = (client) =>
	assert.throws(() => new SqlKeyValueStore(client, 'sqlite'), (err) => err && err.code === 'config/invalid-sql-client')

test('fix2294 control: lawful execute/query functions still serve get', async () => {
	const client = lawfulClient()
	client.execute.acknowledged = true
	client.execute.error = ''
	client.query.acknowledged = true
	client.query.error = ''
	assert.equal(await new SqlKeyValueStore(client, 'sqlite').get('k1'), 'v2')
})

test('fix2294: a definitive field on execute or query refuses invalid-sql-client', () => {
	for (const name of ['execute', 'query']) {
		const byError = lawfulClient()
		byError[name].error = 'function refused'
		throwsInvalidClient(byError)
		const byAck = lawfulClient()
		byAck[name].acknowledged = false
		throwsInvalidClient(byAck)
	}
})

test('fix2294 contrast: a non-function execute/query already refused invalid-sql-client', () => {
	const client = lawfulClient()
	client.query = { error: 'function refused' }
	throwsInvalidClient(client)
})

test('fix2294: a throwing error getter on execute refuses instead of escaping raw', () => {
	const client = lawfulClient()
	Object.defineProperty(client.execute, 'error', {
		get() {
			throw new Error('getter boom')
		}
	})
	throwsInvalidClient(client)
})
