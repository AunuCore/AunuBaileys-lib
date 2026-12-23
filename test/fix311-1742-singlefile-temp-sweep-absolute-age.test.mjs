// fix311-1742 — HB-755 addendum 10: the temp sweep trusted the
// writer pid without an age bound, so a crashed writer's pid
// reused by a live process kept a full copy of key material on
// disk forever. Past the absolute age bound a temp sweeps
// whatever pid it names; a young live-pid temp still survives.
// Fully offline.

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { SingleFileKeyValueStore } from '../dist/esm/store/auth-state.js'

const plantTemp = async (dir, pid, ageMs, label) => {
	const path = join(dir, `auth.json.tmp-${pid}-${label}-1-deadbeef`)
	await fs.writeFile(path, 'key material copy')
	const when = new Date(Date.now() - ageMs)
	await fs.utimes(path, when, when)
	return path
}

const exists = async (path) => {
	try {
		await fs.stat(path)
		return true
	} catch {
		return false
	}
}

test('fix1742: an ancient live-pid temp is swept, a young live-pid temp is kept', async () => {
	const dir = await fs.mkdtemp(join(tmpdir(), 'fix1742-'))
	try {
		const ancient = await plantTemp(dir, process.pid, 3 * 3600 * 1000, 'ancient')
		const young = await plantTemp(dir, process.pid, 10 * 60 * 1000, 'young')
		const store = new SingleFileKeyValueStore(join(dir, 'auth.json'))
		try {
			// The sweep runs at cold load.
			await store.get('anything')
			assert.equal(await exists(ancient), false, 'the 3h live-pid temp is swept on absolute age')
			assert.equal(await exists(young), true, 'the 10m live-pid temp is still spared')
		} finally {
			store.dispose()
		}
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})
