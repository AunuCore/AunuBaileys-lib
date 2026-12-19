// fix332-fix1650-loadmap-fifo-bound — HB-982
// addendum 199 (batch 3.0.32 item 82): SingleFile
// loadMap read the main auth file with a bare
// readFile — a FIFO at the auth path reports stat
// size 0, passed the size pre-check, and blocked the
// read forever past the fileLockTimeoutMs load bound
// (judged only between reads), with dispose unable
// to free it; a file grown past the cap after the
// pre-check was pulled whole before the post-read
// byte check could refuse. The load now opens
// non-blocking, proves a regular file from the
// handle, pulls at most the cap + 1 byte, and stamps
// from that same handle. The FIFO case runs in a
// child process for the same reason as fix1646.

import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { SingleFileKeyValueStore } from '../dist/esm/store/auth-state.js'

const DIST_AUTH_STATE = new URL('../dist/esm/store/auth-state.js', import.meta.url).pathname

const settleWithin = async (promise, ms) => {
	let timer
	const raced = await Promise.race([
		promise.then(
			(value) => `resolved:${String(value)}`,
			(err) => `rejected:${err?.code ?? 'nocode'}`
		),
		new Promise((resolve) => {
			timer = setTimeout(() => resolve('pending'), ms)
		})
	])
	clearTimeout(timer)
	return raced
}

test('control: a regular valid file loads its value', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'fix1650-a-'))
	const path = join(dir, 'auth.json')
	writeFileSync(path, JSON.stringify({ version: 1, entries: { k1: 'v1' } }))
	const store = new SingleFileKeyValueStore(path, { fileLockTimeoutMs: 300 })
	try {
		assert.equal(await settleWithin(store.get('k1'), 2000), 'resolved:v1')
	} finally {
		store.dispose()
	}
})

test('control: an absent file loads as empty', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'fix1650-b-'))
	const store = new SingleFileKeyValueStore(join(dir, 'auth.json'), { fileLockTimeoutMs: 300 })
	try {
		assert.equal(await settleWithin(store.get('k1'), 2000), 'resolved:undefined')
	} finally {
		store.dispose()
	}
})

test('control: a directory at the auth path keeps the transient backend-failed verdict', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'fix1650-c-'))
	const path = join(dir, 'auth.json')
	execFileSync('mkdir', [path])
	const store = new SingleFileKeyValueStore(path, { fileLockTimeoutMs: 300 })
	try {
		assert.equal(await settleWithin(store.get('k1'), 2000), 'rejected:auth-state/backend-failed')
	} finally {
		store.dispose()
	}
})

test('a FIFO at the auth path settles corrupt-file instead of hanging the load', async (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'fix1650-d-'))
	const path = join(dir, 'auth.json')
	try {
		execFileSync('mkfifo', [path])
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
			 store.get('k1').then(() => console.log('child-settled:resolved'), (err) => console.log('child-settled:' + (err?.code ?? 'nocode')))`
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
	assert.equal(settled, true, `the load must settle instead of hanging, output so far: ${childOut}`)
	assert.match(childOut, /child-settled:auth-state\/corrupt-file/)
})
