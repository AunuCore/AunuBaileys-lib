// fix2058 (HB-982 addendum 236): a corrupt single-file store
// echoed a foreign megabyte entry key whole in the error
// context on the non-string-value branch, before any cap
// judged it. The context now reports the key length, like
// the caps branch. Fully offline.

import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { SingleFileKeyValueStore } from '../dist/esm/store/auth-state.js'

test('fix2058: a huge non-string entry key reports its length, not itself', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'fix2058-'))
	const path = join(dir, 'auth.json')
	writeFileSync(path, JSON.stringify({ version: 1, entries: { ['k'.repeat(1_000_000)]: 123 } }))
	const store = new SingleFileKeyValueStore(path)
	let caught
	try {
		await store.get('creds')
	} catch (err) {
		caught = err
	}

	assert.equal(caught?.code, 'auth-state/corrupt-file')
	assert.equal(caught.context.key, undefined)
	assert.equal(caught.context.keyLength, 1_000_000)
	store.dispose()
})

test('fix2058 control: a short non-string entry key still refuses corrupt-file', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'fix2058-'))
	const path = join(dir, 'auth.json')
	writeFileSync(path, JSON.stringify({ version: 1, entries: { creds: 123 } }))
	const store = new SingleFileKeyValueStore(path)
	await assert.rejects(store.get('creds'), (err) => err.code === 'auth-state/corrupt-file' && err.context.keyLength === 5)
	store.dispose()
})
