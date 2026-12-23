// fix313-2041-single-file-sweep-temp-cap.test.mjs — HB-982
// addendum 224 (batch 3.1.3 item 371): sweepStaleTemps read
// the whole directory with readdir and stat/unlinked every
// temp sequentially without bound before creds could load.
// The sweep now streams through opendir and examines at most
// 25.000 entries per cold load (the migration enumeration
// ceiling); stale temps past the cap wait for the next load.

import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { SingleFileKeyValueStore } from '../dist/esm/store/auth-state.js'

// Past the absolute steal bound, so every planted temp is
// sweepable whatever pid it names.
const STALE = new Date(Date.now() - 3 * 60 * 60 * 1000)

const plantTemps = async (dir, count) => {
	for (let start = 0; start < count; start += 1000) {
		const batch = []
		for (let i = start; i < Math.min(start + 1000, count); i += 1) {
			const path = join(dir, `auth.json.tmp-999999-${i}`)
			batch.push(writeFile(path, '').then(() => utimes(path, STALE, STALE)))
		}
		await Promise.all(batch)
	}
}

const remainingTemps = async (dir) => (await readdir(dir)).filter((name) => name.startsWith('auth.json.tmp-')).length

test('control: a few stale temps are swept whole on load', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'fix2041-'))
	try {
		const path = join(dir, 'auth.json')
		await new SingleFileKeyValueStore(path).set('k', 'v1')
		await plantTemps(dir, 3)
		assert.equal(await new SingleFileKeyValueStore(path).get('k'), 'v1')
		assert.equal(await remainingTemps(dir), 0)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('one cold load examines a capped slice; the residue is swept by later loads', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'fix2041-'))
	try {
		const path = join(dir, 'auth.json')
		await new SingleFileKeyValueStore(path).set('k', 'v1')
		await plantTemps(dir, 25_010)
		assert.equal(await new SingleFileKeyValueStore(path).get('k'), 'v1')
		const residue = await remainingTemps(dir)
		assert.ok(residue > 0, `the cap must leave residue past 25.000 examined entries (residue=${residue})`)
		for (let load = 0; load < 5 && (await remainingTemps(dir)) > 0; load += 1) {
			assert.equal(await new SingleFileKeyValueStore(path).get('k'), 'v1')
		}
		assert.equal(await remainingTemps(dir), 0, 'later cold loads sweep the residue')
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})
