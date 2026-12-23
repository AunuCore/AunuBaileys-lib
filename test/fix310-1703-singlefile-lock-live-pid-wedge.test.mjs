// fix310-1703-singlefile-lock-live-pid-wedge.test.mjs —
// HB-755 addendum 9 (fix1703): the lock steal trusted
// the token pid without any age bound, so a lock naming
// a live pid (a reused pid, pid 1, or an orphan left by
// a failed handle close) wedged every writer forever.
// The token now carries its start time and a lock older
// than the absolute bound (twice the maximum lock
// deadline plus slack) is stolen even when its pid is
// alive; a young live-pid lock is still never stolen.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { SingleFileKeyValueStore } from '../dist/esm/store/auth-state.js'

const THREE_HOURS_MS = 3 * 3600 * 1000

const plantLock = async (p, token, ageMs) => {
	const lockPath = `${p}.lock`
	await fs.writeFile(lockPath, token)
	const when = new Date(Date.now() - ageMs)
	await fs.utimes(lockPath, when, when)
}

test('control: a stale dead-pid lock is stolen', async () => {
	const dir = await fs.mkdtemp(join(tmpdir(), 'fix1703-'))
	try {
		const p = join(dir, 'auth.json')
		const deadPid = spawnSync(process.execPath, ['-e', '']).pid
		await plantLock(p, `${deadPid}:probe:x`, THREE_HOURS_MS)
		const store = new SingleFileKeyValueStore(p, { fileLockTimeoutMs: 2000 })
		try {
			await store.set('k', 'v')
			assert.equal(await store.get('k'), 'v')
		} finally {
			store.dispose()
		}
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

test('control: a young live-pid lock is never stolen', async () => {
	const dir = await fs.mkdtemp(join(tmpdir(), 'fix1703-'))
	try {
		const p = join(dir, 'auth.json')
		await plantLock(p, `${process.pid}:probe:${Date.now()}:x`, 10 * 60 * 1000)
		const store = new SingleFileKeyValueStore(p, { fileLockTimeoutMs: 300 })
		try {
			await assert.rejects(store.set('k', 'v'), (err) => err && err.code === 'auth-state/lock-timeout')
		} finally {
			store.dispose()
		}
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

test('an ancient live-pid lock (old token form) is stolen on age', async () => {
	const dir = await fs.mkdtemp(join(tmpdir(), 'fix1703-'))
	try {
		const p = join(dir, 'auth.json')
		await plantLock(p, `${process.pid}:probe:x`, THREE_HOURS_MS)
		const store = new SingleFileKeyValueStore(p, { fileLockTimeoutMs: 2000 })
		try {
			await store.set('k', 'v')
			assert.equal(await store.get('k'), 'v')
		} finally {
			store.dispose()
		}
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

test('an ancient live-pid lock is stolen on its token start time even with a fresh mtime', async () => {
	const dir = await fs.mkdtemp(join(tmpdir(), 'fix1703-'))
	try {
		const p = join(dir, 'auth.json')
		await plantLock(p, `${process.pid}:probe:${Date.now() - THREE_HOURS_MS}:x`, 0)
		const store = new SingleFileKeyValueStore(p, { fileLockTimeoutMs: 2000 })
		try {
			await store.set('k', 'v')
			assert.equal(await store.get('k'), 'v')
		} finally {
			store.dispose()
		}
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})
