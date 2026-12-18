// fix328-fix1220 — HB-646 addendum 2: the SingleFile 0600
// tightening lived only on the write path, so a
// pre-existing creds file at 0644 stayed world-readable
// through every read-only session. Loading now tightens
// the mode best-effort. The trial fails without the fix;
// the control pins a store-created file's mode.

import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { SingleFileKeyValueStore } from '../dist/esm/store/auth-state.js'

const modeOf = (path) => (statSync(path).mode & 0o777).toString(8)

test('fix1220: a read tightens a pre-existing 0644 creds file to 0600', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'fix328-1220-'))
	const path = join(dir, 'auth.json')
	writeFileSync(path, JSON.stringify({ version: 1, entries: { k: 'v' } }))
	chmodSync(path, 0o644)
	const store = new SingleFileKeyValueStore(path)
	try {
		assert.equal(await store.get('k'), 'v')
		assert.equal(modeOf(path), '600')
	} finally {
		store.dispose()
	}
})

test('fix1220: list tightens it too', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'fix328-1220-'))
	const path = join(dir, 'auth.json')
	writeFileSync(path, JSON.stringify({ version: 1, entries: { k: 'v' } }))
	chmodSync(path, 0o644)
	const store = new SingleFileKeyValueStore(path)
	try {
		assert.deepEqual(await store.list(''), ['k'])
		assert.equal(modeOf(path), '600')
	} finally {
		store.dispose()
	}
})

test('fix1220 control: a store-created file is 0600 and stays readable', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'fix328-1220-'))
	const path = join(dir, 'auth.json')
	const store = new SingleFileKeyValueStore(path)
	try {
		await store.set('k', 'v')
		assert.equal(modeOf(path), '600')
		assert.equal(await store.get('k'), 'v')
		assert.equal(modeOf(path), '600')
	} finally {
		store.dispose()
	}
})
