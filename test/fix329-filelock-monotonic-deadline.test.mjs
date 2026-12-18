// fix329-filelock-monotonic-deadline.test.mjs —
// batch 3.0.29 item 63 (HB-755 addendum 8, fix1330): the
// SingleFileKeyValueStore elapsed bounds (file-lock wait,
// load retry, persist retry) ran on Date.now() — a
// forward wall-clock jump failed a healthy lock wait
// with auth-state/lock-timeout instantly, a backward jump
// stretched the wait past fileLockTimeoutMs. The bounds
// are monotonic now; the lock-steal mtime judgement
// stays wall-clock (file mtimes are wall-clock).
// Fully offline; Date.now is patched per case and always
// restored.

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { SingleFileKeyValueStore } from '../dist/esm/store/auth-state.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const holdLock = (path) => writeFileSync(`${path}.lock`, `${process.pid}:probe:deadbeef`, { mode: 0o600 })

const withClock = async (run) => {
	const realNow = Date.now
	let offset = 0
	Date.now = () => realNow() + offset
	try {
		return await run((jumpMs) => {
			offset = jumpMs
		})
	} finally {
		Date.now = realNow
	}
}

test('fix1330: a forward wall-clock jump does not kill a healthy lock wait', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'fix1330-'))
	try {
		const path = join(dir, 'fwd.json')
		holdLock(path)
		const store = new SingleFileKeyValueStore(path, { fileLockTimeoutMs: 5000 })
		const verdict = await withClock(async (jump) => {
			const pending = store.set('k', 'v').then(
				() => 'resolved',
				(e) => e?.code ?? 'raw'
			)
			await sleep(50)
			jump(60_000)
			await sleep(150)
			unlinkSync(`${path}.lock`)
			return pending
		})
		assert.equal(verdict, 'resolved', 'the wait must survive the jump and land once the lock releases')
		store.dispose?.()
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('fix1330: a backward wall-clock jump does not stretch the lock bound', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'fix1330-'))
	try {
		const path = join(dir, 'back.json')
		holdLock(path)
		const store = new SingleFileKeyValueStore(path, { fileLockTimeoutMs: 300 })
		const verdict = await withClock(async (jump) => {
			const pending = store.set('k', 'v').then(
				() => 'resolved',
				(e) => e?.code ?? 'raw'
			)
			await sleep(50)
			jump(-60_000)
			return Promise.race([pending, sleep(1500).then(() => 'still-pending')])
		})
		assert.equal(verdict, 'auth-state/lock-timeout', 'the monotonic bound must still fire')
		store.dispose?.()
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('fix1330 control: no jump, a held lock times out at the bound', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'fix1330-'))
	try {
		const path = join(dir, 'ctl.json')
		holdLock(path)
		const store = new SingleFileKeyValueStore(path, { fileLockTimeoutMs: 300 })
		const verdict = await store.set('k', 'v').then(
			() => 'resolved',
			(e) => e?.code ?? 'raw'
		)
		assert.equal(verdict, 'auth-state/lock-timeout')
		store.dispose?.()
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})
