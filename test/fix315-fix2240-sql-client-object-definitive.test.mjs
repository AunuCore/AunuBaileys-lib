// fix2240 (HB-1015 addendum 125): a lawful SqlAuthClient
// object carrying a definitive refusal field beside
// execute/query still served gets, though the backend
// declared itself failed. The client object is now judged
// in the constructor snapshot with the same
// config/invalid-sql-client verdict an error-only client
// already took. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SqlKeyValueStore } from '../dist/esm/store/auth-state.js'

const lawfulClient = (extra = {}) => ({
	execute: async () => undefined,
	query: async () => [{ k: 'k1', v: 'v2' }],
	...extra
})

const throwsInvalidClient = (client) =>
	assert.throws(() => new SqlKeyValueStore(client, 'sqlite'), (err) => err && err.code === 'config/invalid-sql-client')

test('fix2240 control: a lawful client object still serves get', async () => {
	assert.equal(await new SqlKeyValueStore(lawfulClient(), 'sqlite').get('k1'), 'v2')
	assert.equal(await new SqlKeyValueStore(lawfulClient({ acknowledged: true, error: '' }), 'sqlite').get('k1'), 'v2')
})

test('fix2240: a definitive field beside lawful client methods refuses invalid-sql-client', () => {
	throwsInvalidClient(lawfulClient({ acknowledged: false }))
	throwsInvalidClient(lawfulClient({ error: 'client refused' }))
})

test('fix2240 contrast: an error-only client already refused invalid-sql-client', () => {
	throwsInvalidClient({ error: 'client refused' })
	throwsInvalidClient({})
})

test('fix2240: a throwing error getter on the client refuses instead of escaping raw', () => {
	const client = lawfulClient()
	Object.defineProperty(client, 'error', {
		get() {
			throw new Error('getter boom')
		}
	})
	throwsInvalidClient(client)
})
