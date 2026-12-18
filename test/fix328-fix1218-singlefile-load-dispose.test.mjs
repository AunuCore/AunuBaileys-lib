// fix328-fix1218 — HB-631 addendum 25: the SingleFile
// loadMap retry loop judged only its deadline, never
// disposal — a get retrying under a continuously renaming
// sibling settled load-timeout a second or more after
// dispose(), while a get issued after dispose refused
// closed at once. The retry now judges disposal first and
// its backoff wakes at dispose. The trial fails without
// the fix; controls pin the closed and quiet verdicts.

import assert from 'node:assert/strict'
import { mkdtempSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { SingleFileKeyValueStore } from '../dist/esm/store/auth-state.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('fix1218: dispose during a load retry settles closed at once', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'fix328-1218-'))
	const path = join(dir, 'auth.json')
	const mk = (n, pad) => { const e = {}; for (let i = 0; i < n; i++) e['k' + i] = 'v'.repeat(pad); e.k = 'target'; return JSON.stringify({ version: 1, entries: e }) }
	const A = mk(8000, 60)
	const B = mk(8000, 61)
	writeFileSync(path, A)
	const store = new SingleFileKeyValueStore(path, { fileLockTimeoutMs: 2500 })
	let flip = false
	const iv = setInterval(() => { flip = !flip; const t = path + '.ext'; writeFileSync(t, flip ? B : A); renameSync(t, path) }, 2)
	try {
		const t0 = Date.now()
		let settleMs = -1
		let verdict = 'pending'
		const p = store.get('k').then(
			(v) => { settleMs = Date.now() - t0; verdict = `resolved:${String(v)}` },
			(e) => { settleMs = Date.now() - t0; verdict = `rejected:${e.code}` }
		)
		await sleep(150)
		const disposeAt = Date.now() - t0
		store.dispose()
		await p
		assert.ok(disposeAt < 1000)
		assert.equal(verdict, 'rejected:auth-state/closed')
		assert.ok(settleMs - disposeAt < 1000, `settled ${settleMs - disposeAt}ms after dispose`)
	} finally {
		clearInterval(iv)
		store.dispose()
	}
})

test('fix1218 control: get after dispose refuses closed fast, quiet get resolves', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'fix328-1218-'))
	const path = join(dir, 'auth.json')
	writeFileSync(path, JSON.stringify({ version: 1, entries: { k: 'target' } }))
	const store = new SingleFileKeyValueStore(path, { fileLockTimeoutMs: 2500 })
	assert.equal(await store.get('k'), 'target')
	store.dispose()
	const t0 = Date.now()
	await assert.rejects(() => store.get('k'), (err) => err.code === 'auth-state/closed')
	assert.ok(Date.now() - t0 < 300)
})
