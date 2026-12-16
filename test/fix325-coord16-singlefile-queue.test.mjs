// Fix 3.0.25 COORD16 regression tests — HB-1059
// addendum 5 (item 423): SingleFileKeyValueStore used
// directly queued writes on its tail chain without a
// depth cap — writes fired without await retained one
// closure and payload each behind a slow persist, with
// no queue-full signal. The chain is now capped at the
// adapter's 500-write depth; past the cap a write
// refuses structured with auth-state/queue-full, and the
// depth is released as writes settle. Fully offline.

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { SingleFileKeyValueStore } from '../dist/esm/store/auth-state.js'

const withDir = async (run) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix325-coord16-singlefile-'))
	try {
		await run(dir)
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
}

test('HB-1059 add. 5: writes past the depth cap refuse structured at issue time', async () => {
	await withDir(async (dir) => {
		const store = new SingleFileKeyValueStore(path.join(dir, 'auth.json'))
		const attempts = []
		// Issued synchronously without await: the first
		// write cannot settle before the loop ends, so the
		// depth the cap judges is exact.
		for (let index = 0; index < 700; index += 1) {
			attempts.push(
				store.set(`k${index}`, 'v').then(
					() => 'resolved',
					(err) => err.code
				)
			)
		}

		const outcomes = await Promise.all(attempts)
		assert.equal(outcomes.filter((outcome) => outcome === 'resolved').length, 500, 'the first 500 writes land')
		assert.equal(
			outcomes.filter((outcome) => outcome === 'auth-state/queue-full').length,
			200,
			'exactly the writes past the 500 cap refuse'
		)
		assert.equal((await store.list('k')).length, 500)

		// The depth drains back to zero: new writes work.
		await store.set('after', 'v')
		assert.equal(await store.get('after'), 'v')
		store.dispose()
	})
})

test('HB-1059 add. 5 control: awaited writes never meet the cap', async () => {
	await withDir(async (dir) => {
		const store = new SingleFileKeyValueStore(path.join(dir, 'auth.json'))
		for (let index = 0; index < 20; index += 1) {
			await store.set(`k${index}`, 'v')
		}

		assert.equal((await store.list('k')).length, 20)
		store.dispose()
	})
})
