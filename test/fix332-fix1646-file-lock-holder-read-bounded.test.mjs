// fix332-fix1646-file-lock-holder-read-bounded —
// HB-982 addendum 198 (batch 3.0.32 item 78):
// readLockHolderPid read the lock file with a bare
// readFile — a FIFO planted at the lock path blocked
// the read forever, past the written fileLockTimeoutMs
// bound (the deadline check sits after the pid read),
// and a giant regular lock file was pulled whole on
// every retry pass. The token read is now bounded:
// non-blocking open, regular-file proof from the
// handle, at most 256+1 bytes pulled; an unreadable
// token proves no live holder. The release-token
// verification reads under the same bound. The FIFO
// case runs in a child process: a blocked threadpool
// read would hang this process's own exit too.

import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { SingleFileKeyValueStore } from '../dist/esm/store/auth-state.js'

const DIST_AUTH_STATE = new URL('../dist/esm/store/auth-state.js', import.meta.url).pathname

const settleWithin = async (promise, ms) => {
	let timer
	const raced = await Promise.race([
		promise.then(
			() => 'resolved',
			(err) => `rejected:${err?.code ?? 'nocode'}`
		),
		new Promise((resolve) => {
			timer = setTimeout(() => resolve('pending'), ms)
		})
	])
	clearTimeout(timer)
	return raced
}

test('control: no lock file — set resolves', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'fix1646-a-'))
	const store = new SingleFileKeyValueStore(join(dir, 'auth.json'), { fileLockTimeoutMs: 300 })
	try {
		assert.equal(await settleWithin(store.set('k1', 'v1'), 2000), 'resolved')
	} finally {
		store.dispose()
	}
})

test('control: a stale regular lock with a dead pid is stolen', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'fix1646-b-'))
	const path = join(dir, 'auth.json')
	writeFileSync(`${path}.lock`, '999999:stale:deadbeef')
	const old = new Date(Date.now() - 120_000)
	utimesSync(`${path}.lock`, old, old)
	const store = new SingleFileKeyValueStore(path, { fileLockTimeoutMs: 300 })
	try {
		assert.equal(await settleWithin(store.set('k1', 'v1'), 3000), 'resolved')
	} finally {
		store.dispose()
	}
})

test('control: a stale giant lock file is stolen without being pulled whole', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'fix1646-c-'))
	const path = join(dir, 'auth.json')
	writeFileSync(`${path}.lock`, `999999:stale:${'x'.repeat(1024 * 1024)}`)
	const old = new Date(Date.now() - 120_000)
	utimesSync(`${path}.lock`, old, old)
	const store = new SingleFileKeyValueStore(path, { fileLockTimeoutMs: 300 })
	try {
		assert.equal(await settleWithin(store.set('k1', 'v1'), 3000), 'resolved')
	} finally {
		store.dispose()
	}
})

test('a FIFO at the lock path settles at the lock deadline instead of hanging', async (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'fix1646-d-'))
	const path = join(dir, 'auth.json')
	try {
		execFileSync('mkfifo', [`${path}.lock`])
	} catch {
		t.skip('mkfifo unavailable')
		return
	}
	const child = spawn(
		process.execPath,
		[
			'--input-type=module',
			'-e',
			`import { SingleFileKeyValueStore } from ${JSON.stringify(DIST_AUTH_STATE)}
			 const store = new SingleFileKeyValueStore(${JSON.stringify(path)}, { fileLockTimeoutMs: 300 })
			 store.set('k1', 'v1').then(() => console.log('child-settled:resolved'), (err) => console.log('child-settled:' + (err?.code ?? 'nocode')))`
		],
		{ stdio: ['ignore', 'pipe', 'pipe'] }
	)
	let childOut = ''
	child.stdout.on('data', (chunk) => {
		childOut += chunk
	})
	const settled = await new Promise((resolve) => {
		const timer = setTimeout(() => resolve(false), 4000)
		child.stdout.on('data', () => {
			if (childOut.includes('child-settled')) {
				clearTimeout(timer)
				resolve(true)
			}
		})
		child.on('exit', () => {
			clearTimeout(timer)
			resolve(childOut.includes('child-settled'))
		})
	})
	child.kill('SIGKILL')
	assert.equal(settled, true, `the write must settle at its lock deadline, output so far: ${childOut}`)
	assert.match(childOut, /child-settled:auth-state\/lock-timeout/)
})
