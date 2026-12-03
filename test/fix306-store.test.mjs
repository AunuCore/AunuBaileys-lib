// Fix batch 3.0.6 — store / auth-state regressions.
//
// - HB-755 ADDENDUM 2: SingleFileKeyValueStore.loadMap() stamped a
//   stale snapshot as fresh — the cold load read the file and only
//   THEN stat-ed it for the cache stamp, so a sibling instance's
//   rename landing between the read and the stat (including during
//   JSON.parse) left the cache holding the pre-rename bytes under
//   the post-rename stamp. Every later freshness check trusted the
//   skewed stamp, and the addendum-1 write guard compared that same
//   skewed stamp against the current stat (both post-rename, so it
//   passed) — a following write then clobbered the sibling's keys
//   for good. The load now stats before AND after the read+parse
//   and re-reads while the two stamps differ, so the recorded stamp
//   always describes the bytes actually cached.
// The storm below is the run-1861 probe pattern as a suite test:
// two instances on one path, one writing steadily while the other
// reads keys that are already durable and writes its own — no
// stale read, no clobber, no missing key may survive it.
// Fully offline; temp dirs only.

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { SingleFileKeyValueStore } from '../dist/esm/store/index.js'

const tempDir = async (t) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix306-store-'))
	t.after(async () => {
		await fs.rm(dir, { recursive: true, force: true })
	})
	return dir
}

const readRawEntries = async (file) => {
	const text = await fs.readFile(file, 'utf8')
	const parsed = JSON.parse(text)
	return new Map(Object.entries(parsed.entries))
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('HB-755 add.2: a two-instance write storm produces no stale reads and no clobbered keys', async (t) => {
	const dir = await tempDir(t)
	const file = path.join(dir, 'auth.json')
	const a = new SingleFileKeyValueStore(file)
	const b = new SingleFileKeyValueStore(file)
	await a.get('prime')
	await b.get('prime')

	const big = 'v'.repeat(2048)
	const resolved = [] // B keys whose set() fully resolved, in order
	let bDone = false
	const bLoop = (async () => {
		for (let i = 0; i < 600; i++) {
			await b.set(`bk${i}`, big + String(i))
			resolved.push(`bk${i}`)
		}

		bDone = true
	})()

	const staleReads = [] // get() missed a key that IS in the raw file
	const clobbers = [] // a key resolved before an A.set, missing from the raw file right after it
	const setRejections = []
	const trials = 200
	for (let trial = 0; trial < trials; trial++) {
		// Random phase: break any phase-lock between B's write cycle
		// and A's trials, exactly as the probe did.
		await sleep(Math.floor(Math.random() * 20))
		const before = resolved.length > 0 ? resolved[resolved.length - 1] : undefined
		if (before !== undefined) {
			await a.get(before)
		}

		// Give a B write whose rename landed during the get above a
		// chance to resolve.
		await sleep(1)
		const latestNow = resolved.length > 0 ? resolved[resolved.length - 1] : undefined
		if (latestNow !== undefined && latestNow !== before) {
			// This key was durable BEFORE this get started. If the
			// get returns undefined while the raw file holds it,
			// A's cache claims a fresh stamp over stale bytes.
			const got = await a.get(latestNow)
			if (got === undefined) {
				const raw = await readRawEntries(file)
				if (raw.has(latestNow)) {
					staleReads.push({ trial, key: latestNow })
				}
			}
		}

		const beforeSet = [...resolved] // keys resolved before this A.set starts
		try {
			await a.set(`ak${trial}`, 'a'.repeat(64))
		} catch (err) {
			setRejections.push({ trial, code: err?.code ?? err?.name ?? 'unknown' })
			continue
		}

		const rawAfter = await readRawEntries(file)
		for (const key of beforeSet) {
			if (!rawAfter.has(key)) {
				clobbers.push({ trial, key })
			}
		}
	}

	await bLoop
	assert.equal(bDone, true)

	// Final quiet check: every resolved B key + every A key is in
	// the file once the storm settles.
	const rawFinal = await readRawEntries(file)
	const missingFinal = []
	for (const key of resolved) {
		if (!rawFinal.has(key)) {
			missingFinal.push(key)
		}
	}

	for (let trial = 0; trial < trials; trial++) {
		if (!rawFinal.has(`ak${trial}`)) {
			missingFinal.push(`ak${trial}`)
		}
	}

	assert.deepEqual(setRejections, [], 'no write in the storm may reject')
	assert.deepEqual(staleReads, [], 'a get for an already-durable key must never miss it over a skewed stamp')
	assert.deepEqual(clobbers, [], "a write must never drop a sibling instance's already-resolved keys")
	assert.deepEqual(missingFinal, [], 'every resolved key of both instances must survive the storm')
})

test('HB-755 add.2: a single instance writing alone loses nothing (control)', async (t) => {
	const dir = await tempDir(t)
	const file = path.join(dir, 'auth.json')
	const b = new SingleFileKeyValueStore(file)
	await b.get('prime')
	for (let i = 0; i < 300; i++) {
		await b.set(`bk${i}`, 'v'.repeat(2048) + String(i))
	}

	const raw = await readRawEntries(file)
	const missing = []
	for (let i = 0; i < 300; i++) {
		if (!raw.has(`bk${i}`)) {
			missing.push(`bk${i}`)
		}
	}

	assert.deepEqual(missing, [])
})
