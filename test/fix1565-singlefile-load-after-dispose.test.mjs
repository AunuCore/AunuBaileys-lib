// fix1565-singlefile-load-after-dispose.test.mjs — HB-631
// addendum 30 (batch 3.0.31 item 97): SingleFileKeyValueStore
// get/list that started before dispose() still resolved
// values after it — loadMap judged disposal only at its head
// and in the retry path, never after the stat/read settled.
// loadMap now re-judges the latch after every settle, before
// filling the cache or answering.

import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { SingleFileKeyValueStore } from '../dist/esm/store/auth-state.js'

const closed = (err) => err && err.code === 'auth-state/closed'

test('cache-hit get started before dispose refuses closed', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'fix1565-'))
	const store = new SingleFileKeyValueStore(join(dir, 'auth.json'))
	await store.set('creds', 'secret-value')
	assert.equal(await store.get('creds'), 'secret-value')
	const pending = store.get('creds')
	store.dispose()
	await assert.rejects(pending, closed)
	await assert.rejects(store.get('creds'), closed)
})

test('first-load get started before dispose refuses closed', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'fix1565-'))
	const path = join(dir, 'auth.json')
	const seed = new SingleFileKeyValueStore(path)
	await seed.set('creds', 'secret-value')
	seed.dispose()
	const store = new SingleFileKeyValueStore(path)
	const pending = store.get('creds')
	store.dispose()
	await assert.rejects(pending, closed)
})

test('list started before dispose refuses closed', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'fix1565-'))
	const path = join(dir, 'auth.json')
	const seed = new SingleFileKeyValueStore(path)
	await seed.set('creds', 'secret-value')
	seed.dispose()
	const store = new SingleFileKeyValueStore(path)
	const pending = store.list('')
	store.dispose()
	await assert.rejects(pending, closed)
})

test('control: an undisposed store reads normally', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'fix1565-'))
	const store = new SingleFileKeyValueStore(join(dir, 'auth.json'))
	await store.set('creds', 'secret-value')
	assert.equal(await store.get('creds'), 'secret-value')
	assert.deepEqual(await store.list(''), ['creds'])
	store.dispose()
})
