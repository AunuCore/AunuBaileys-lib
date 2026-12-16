// fix325-f-singlefile.test.mjs — Batch 3.0.25 regression
// tests (group F, store/auth/migration):
// - HB-755 add. 7: the SingleFile lock steal judged only
//   mtime age — a live holder past the 30 s window lost
//   its lock to a second writer. The steal now reads the
//   holder pid from the lock token and never steals from
//   a live holder.
// - HB-1015 add. 29: a SingleFile root carrying a foreign
//   key read as a healthy store.
// - HB-729 add. 19: a fileLockTimeoutMS typo constructed
//   cleanly on the factory and the store.
// Fully offline.

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { SingleFileKeyValueStore, useSingleFileAuthState } from '../dist/esm/store/auth-state.js'

const hasCode = (code) => (err) => err && err.code === code

const rejectsWithCode = async (promise, code) => {
	await assert.rejects(promise, (err) => {
		assert.equal(err?.code, code, `expected ${code}, got ${err?.code ?? err}`)
		return true
	})
}

const withDir = async (run) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix325-f-singlefile-'))
	try {
		await run(dir)
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
}

test('HB-755 add.7: a lock naming a live pid is not stolen on age; a dead pid is', async () => {
	await withDir(async (dir) => {
		const file = path.join(dir, 'auth.json')
		const lockPath = `${file}.lock`
		// A lock held by THIS live process, aged past the
		// stale window: the writer must wait for its own
		// deadline and refuse structured, never steal.
		await fs.writeFile(lockPath, `${process.pid}:otherinstance:deadbeef`)
		const past = new Date(Date.now() - 31_000)
		await fs.utimes(lockPath, past, past)
		const store = new SingleFileKeyValueStore(file, { fileLockTimeoutMs: 300 })
		await rejectsWithCode(store.set('k', 'v'), 'auth-state/lock-timeout')
		assert.equal(await fs.readFile(lockPath, 'utf8'), `${process.pid}:otherinstance:deadbeef`, 'the live lock was not stolen')
		store.dispose()

		// The same aged lock naming a dead pid is residue:
		// it is stolen and the write lands.
		await fs.writeFile(lockPath, '999999999:deadinstance:deadbeef')
		await fs.utimes(lockPath, past, past)
		const store2 = new SingleFileKeyValueStore(file, { fileLockTimeoutMs: 3000 })
		await store2.set('k', 'v')
		assert.equal(await store2.get('k'), 'v', 'the dead holder lock was stolen and the write landed')
		store2.dispose()
	})
})

test('HB-755 add.7: an aged lock with an unreadable token is still stolen', async () => {
	await withDir(async (dir) => {
		const file = path.join(dir, 'auth.json')
		const lockPath = `${file}.lock`
		await fs.writeFile(lockPath, 'not-a-token')
		const past = new Date(Date.now() - 31_000)
		await fs.utimes(lockPath, past, past)
		const store = new SingleFileKeyValueStore(file, { fileLockTimeoutMs: 3000 })
		await store.set('k', 'v')
		assert.equal(await store.get('k'), 'v')
		store.dispose()
	})
})

test('HB-1015 add.29: a SingleFile root with a foreign key is corrupt-file', async () => {
	await withDir(async (dir) => {
		const file = path.join(dir, 'auth.json')
		await fs.writeFile(file, JSON.stringify({ version: 1, entries: { k: 'v' }, foreignRoot: true }))
		const store = new SingleFileKeyValueStore(file)
		await rejectsWithCode(store.get('k'), 'auth-state/corrupt-file')
		store.dispose()

		await fs.writeFile(file, JSON.stringify({ version: 1, entries: { k: 'v' } }))
		const healthy = new SingleFileKeyValueStore(file)
		assert.equal(await healthy.get('k'), 'v', 'the honest root still reads')
		healthy.dispose()
	})
})

test('HB-729 add.19: a fileLockTimeoutMS typo refuses at the store and the factory', async () => {
	await withDir(async (dir) => {
		const file = path.join(dir, 'auth.json')
		assert.throws(() => new SingleFileKeyValueStore(file, { fileLockTimeoutMS: -5 }), hasCode('config/invalid-options'))
		assert.throws(() => useSingleFileAuthState(file, { fileLockTimeoutMS: -5 }), hasCode('config/invalid-options'))
		assert.throws(() => useSingleFileAuthState(file, { fileLockTimeoutMs: -5 }), hasCode('config/invalid-file-lock-timeout'))
		const auth = useSingleFileAuthState(file, { fileLockTimeoutMs: 5000 })
		auth.dispose()
	})
})
