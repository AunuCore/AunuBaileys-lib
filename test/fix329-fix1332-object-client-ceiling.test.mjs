// fix329-fix1332 — HB-975 addendum 159 twin: the
// in-memory object client accepted keys and values
// without the ceilings its sibling stores enforce —
// unbounded entry count, oversized values, and keys
// outside the key shape all landed in the map and
// only failed later, if at all. The client now
// enforces the same entry ceiling, value bound and
// key validation.

import assert from 'node:assert/strict'
import test from 'node:test'

import { InMemoryObjectStorageClient } from '../dist/esm/store/auth-state.js'

// The shared backend key-enumeration ceiling the
// sibling stores enforce (MAX_BACKEND_KEY_ENUMERATION).
const MAX_BACKEND_KEY_ENUMERATION = 50_000

const isCode = (code) => (err) => err !== null && typeof err === 'object' && err.code === code

test('HB-975 add. 159 twin: the entry ceiling refuses a new key but admits an overwrite', async () => {
	const client = new InMemoryObjectStorageClient()
	for (let i = 0; i < MAX_BACKEND_KEY_ENUMERATION; i++) {
		await client.putObject(`k${i}`, 'v')
	}
	await assert.rejects(client.putObject('one-too-many', 'v'), isCode('auth-state/corrupt-record'), 'the 50,001st distinct key refuses structured')
	await client.putObject('k0', 'v2')
	assert.equal(await client.getObject('k0'), 'v2', 'overwriting an existing key at the ceiling still works')
})

test('HB-975 add. 159 twin: an oversized value refuses before it lands', async () => {
	const client = new InMemoryObjectStorageClient()
	const huge = 'x'.repeat(8 * 1024 * 1024 + 1)
	await assert.rejects(client.putObject('big', huge), isCode('auth-state/invalid-value'))
	assert.equal(await client.getObject('big'), undefined, 'the refused value never landed')
})

test('HB-975 add. 159 twin: a key outside the key shape refuses structured', async () => {
	const client = new InMemoryObjectStorageClient()
	await assert.rejects(client.putObject('has space', 'v'), isCode('auth-state/invalid-key'))
	await assert.rejects(client.putObject('nul\u0000key', 'v'), isCode('auth-state/invalid-key'))
	await assert.rejects(client.getObject('has space'), isCode('auth-state/invalid-key'))
})
