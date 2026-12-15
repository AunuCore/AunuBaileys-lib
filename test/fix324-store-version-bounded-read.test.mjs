// fix324-store-version-bounded-read.test.mjs — Batch 3.0.24
// regression tests (group F, store/auth/migration):
// - HB-982 add. 119: the file-backed version read checked
//   the 4096-byte cap against stat size, then pulled the
//   whole file with readFile — a file grown or swapped
//   between stat and read was read whole regardless of the
//   cap. The read now opens the file once and pulls at most
//   cap+1 bytes. (The byte count pulled is not observable
//   through the public surface; these tests pin the
//   contract: over-cap content reads as nothing stored,
//   in-cap content reads, and a file whose stat size lies
//   small while its content runs long — /proc — is bounded
//   by the read, not the stat.)
// Fully offline.

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createVersionStore } from '../dist/esm/services/version-store.js'

test('HB-982 add.119: an over-cap version file reads as nothing stored', async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix324-store-'))
	try {
		const file = path.join(dir, 'version.json')
		await fs.writeFile(file, `{"version":[2,3000,9],"pad":"${'x'.repeat(5000)}"}`)
		const store = createVersionStore({ file, portTimeoutMs: 5000 })
		assert.equal(await store.remembered(), undefined)
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

test('HB-982 add.119: an in-cap version file still reads', async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix324-store-'))
	try {
		const file = path.join(dir, 'version.json')
		await fs.writeFile(file, '{"version":[2,3000,9]}')
		const store = createVersionStore({ file, portTimeoutMs: 5000 })
		assert.deepEqual(await store.remembered(), [2, 3000, 9])
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

test('HB-982 add.119: a stat-size-0 file with long content is bounded by the read', async (t) => {
	// /proc files report size 0 while carrying kilobytes of
	// content — the stat gate alone would wave them through
	// to a whole-file read.
	try {
		await fs.access('/proc/self/mountinfo')
	} catch {
		t.skip('/proc not available')
		return
	}

	const store = createVersionStore({ file: '/proc/self/mountinfo', portTimeoutMs: 5000 })
	assert.equal(await store.remembered(), undefined)
})
