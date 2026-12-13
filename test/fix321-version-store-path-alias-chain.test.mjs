// Fix 3.0.21 regression tests — HB-1000 addendum 5: the
// VersionStore commit chain and single-flight were keyed by the
// raw path string, so two spellings of one file (`/x/v.json` vs
// `/x/./v.json`, relative vs absolute) split the serialization:
// fetches ran twice and concurrent commits raced, letting an older
// version land last.
// Fully offline.

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createVersionStore } from '../dist/esm/services/version-store.js'

test('HB-1000 add. 5: path aliases share one single-flight fetch', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'fix321-version-alias-'))
	try {
		const file = join(dir, 'v.json')
		// String-built alias: path.join would normalize the dot
		// segment away and hide the very split under test.
		const alias = `${dir}/./v.json`
		let fetchCount = 0
		const fetchLatest = async () => {
			fetchCount += 1
			await new Promise((resolve) => setTimeout(resolve, 30))
			return [3, 0, 0]
		}
		const first = createVersionStore({ file, fetchLatest })
		const second = createVersionStore({ file: alias, fetchLatest })
		const [a, b] = await Promise.all([first.resolve(), second.resolve()])
		assert.deepEqual(a, [3, 0, 0])
		assert.deepEqual(b, [3, 0, 0])
		assert.equal(fetchCount, 1, 'aliases of one file must join one flight')
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('HB-1000 add. 5: concurrent alias resolves never regress the stored version', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'fix321-version-alias-'))
	try {
		const file = join(dir, 'v.json')
		const alias = `${dir}/sub/../v.json`
		for (let round = 0; round < 50; round += 1) {
			// Both commits read the same 1.0.0 floor and both
			// decide to write; without one shared chain their
			// renames race and the older version can land last.
			await writeFile(file, JSON.stringify({ version: [1, 0, 0] }))
			// Release both fetches together, the older answer one
			// tick behind: both commits read the 1.0.0 floor
			// before either rename lands (a write is open +
			// write + sync + rename, a read is two steps), and
			// the older rename lands last.
			let release
			const gate = new Promise((resolve) => {
				release = resolve
			})
			const newer = createVersionStore({
				file,
				fetchLatest: async () => {
					await gate
					return [3, 0, 0]
				}
			})
			const older = createVersionStore({
				file: alias,
				fetchLatest: async () => {
					await gate
					await null
					return [2, 0, 0]
				}
			})
			const both = Promise.all([newer.resolve(), older.resolve()])
			release()
			await both
			const stored = JSON.parse(await readFile(file, 'utf8'))
			assert.deepEqual(stored, { version: [3, 0, 0] }, `round ${round}: the older commit landed last`)
		}
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})
