// fix324-store-singlefile-fs-wrap.test.mjs — Batch 3.0.24
// regression tests (group F, store/auth/migration):
// - HB-676 add. 113: SingleFileKeyValueStore used directly
//   threw raw fs errors (EISDIR on read, ENOTDIR/EEXIST on
//   write) with no auth-state/* code. Load and write fs
//   failures now take auth-state/backend-failed; the
//   store's own structured verdicts (corrupt-file, caps)
//   pass through unchanged.
// - HB-1008 add. 2: the file size cap was measured in UTF-16
//   code units at write and bytes at load — a lawful
//   multibyte file persisted past the byte cap and could
//   never reload. Both sides now measure bytes.
// Fully offline.

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { SingleFileKeyValueStore } from '../dist/esm/store/index.js'

const rejectsWithCode = async (promise, code) => {
	await assert.rejects(promise, (err) => {
		assert.ok(err && typeof err.code === 'string' && err.code.includes('/'), `expected a structured error, got: ${err}`)
		assert.equal(err.code, code)
		return true
	})
}

test('HB-676 add.113: reading a directory path refuses as backend-failed, not raw EISDIR', async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix324-store-'))
	try {
		const store = new SingleFileKeyValueStore(dir)
		await rejectsWithCode(store.get('k'), 'auth-state/backend-failed')
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

test('HB-676 add.113: writing under a regular file refuses as backend-failed, not a raw fs error', async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix324-store-'))
	try {
		const blocker = path.join(dir, 'blocker')
		await fs.writeFile(blocker, 'not a directory')
		const store = new SingleFileKeyValueStore(path.join(blocker, 'auth.json'))
		await rejectsWithCode(store.set('k', 'v'), 'auth-state/backend-failed')
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

test('HB-676 add.113: corrupt JSON keeps the corrupt-file verdict; healthy round-trip works', async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix324-store-'))
	try {
		const file = path.join(dir, 'auth.json')
		await fs.writeFile(file, '{not json')
		const corrupt = new SingleFileKeyValueStore(file)
		await rejectsWithCode(corrupt.get('k'), 'auth-state/corrupt-file')

		await fs.rm(file)
		const store = new SingleFileKeyValueStore(file)
		await store.set('k', 'v')
		assert.equal(await store.get('k'), 'v')
		const fresh = new SingleFileKeyValueStore(file)
		assert.equal(await fresh.get('k'), 'v')
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

test('HB-1008 add.2: a multibyte payload past the byte cap refuses at write and the file stays loadable', async () => {
	// Batch 3.0.25 amendment: the ~126 MiB payload (plus the
	// store's tmp-write twin) exceeds a small tmpfs /tmp;
	// stage it under the workspace instead.
	const dir = await fs.mkdtemp(path.join(process.cwd(), '.tmp-fix324-store-'))
	try {
		const file = path.join(dir, 'auth.json')
		const store = new SingleFileKeyValueStore(file)
		// 'é' is 1 UTF-16 code unit, 2 UTF-8 bytes. Each value
		// is within the per-value cap; ten of them exceed the
		// 128 MiB file cap in bytes (~140 MiB) but not in code
		// units (~70M) — the pre-fix write persisted all ten
		// and the file then refused to load.
		const value = 'é'.repeat(7 * 1024 * 1024)
		for (let index = 0; index < 9; index += 1) {
			await store.set(`k${index}`, value)
		}

		await rejectsWithCode(store.set('k9', value), 'auth-state/file-too-large')
		const fresh = new SingleFileKeyValueStore(file)
		assert.equal((await fresh.get('k0')).length, value.length, 'the nine lawful entries must reload')
		assert.equal(await fresh.get('k9'), undefined)
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})
