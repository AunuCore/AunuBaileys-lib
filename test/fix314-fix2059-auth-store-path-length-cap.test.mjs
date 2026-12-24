// fix2059 (HB-982 addendum 237): the single-file auth store
// and the version store accepted a megabyte path whole,
// storing it and echoing/copying it on every operation. Both
// constructors now cap the path at 4096. Fully offline.

import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createVersionStore } from '../dist/esm/services/version-store.js'
import { SingleFileKeyValueStore } from '../dist/esm/store/auth-state.js'

const HUGE_PATH = `/${'a'.repeat(1_000_000)}/auth.json`
const hasCode = (code) => (err) => err && err.code === code

test('fix2059: an overlong single-file auth path is refused at construction', () => {
	assert.throws(() => new SingleFileKeyValueStore(HUGE_PATH), hasCode('config/invalid-auth-path'))
	assert.throws(() => new SingleFileKeyValueStore('a'.repeat(4097)), hasCode('config/invalid-auth-path'))
})

test('fix2059: an overlong version-store file path is refused at construction', () => {
	assert.throws(() => createVersionStore({ file: HUGE_PATH }), hasCode('runtime/version-invalid-options'))
	assert.throws(() => createVersionStore({ file: 'a'.repeat(4097) }), hasCode('runtime/version-invalid-options'))
})

test('fix2059 control: ordinary paths still construct', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'fix2059-'))
	const store = new SingleFileKeyValueStore(join(dir, 'auth.json'))
	await store.set('creds', 'value')
	assert.equal(await store.get('creds'), 'value')
	store.dispose()
	assert.ok(createVersionStore({ file: join(dir, 'version.json') }))
})
