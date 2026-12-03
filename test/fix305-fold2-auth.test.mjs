// Fix batch 3.0.5 fold-2 regression tests for the auth-state
// cluster (run-1854 findings, queued post-3.0.4):
// - HB-787: two SingleFileKeyValueStore instances on one path shared
//   temp file names (`${path}.tmp-<pid>-<counter>`, counter
//   per-instance from 0), so concurrent writes collided — the loser's
//   rename threw a raw ENOENT and its record never landed. Temp names
//   now carry a per-instance random component.
// - HB-788: the adapter's saveRetiredSenderKeyIds had no
//   serializeCollection and no enforceCap — 1,001 retired-id state
//   keys persisted with zero evictions while InMemorySignalStore
//   caps the same collection at 1,000. The save is now serialized
//   and capped at 1,000 with the adapter's oldest-written-first
//   eviction, reported under the 'senderKey' kind.
// - HB-755 addendum 1: the HB-755 stamp check in loadMap() was not
//   atomic with the write that used the snapshot — a sibling
//   instance's rename landing between the check and this instance's
//   rename was silently clobbered even though both writes resolved.
//   enqueueWrite now re-checks the stamp immediately before its
//   rename and reloads + re-applies the mutation when the file
//   changed under its snapshot.
// Fully offline; temp dirs only.

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { MemoryAuthKeyValueStore, SingleFileKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/index.js'

const tempDir = async (t) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix305-fold2-auth-'))
	t.after(async () => {
		await fs.rm(dir, { recursive: true, force: true })
	})
	return dir
}

// Large values widen the write+fsync window so the cross-instance
// races below reproduce reliably (the run-1854 probe used 128 KB).
const bigValue = (marker) => marker.repeat(128 * 1024)

test('HB-787: two instances on one path writing concurrently — no raw ENOENT, no rejected write', async (t) => {
	const dir = await tempDir(t)
	const file = path.join(dir, 'auth.json')
	const a = new SingleFileKeyValueStore(file)
	const b = new SingleFileKeyValueStore(file)
	// Prime both caches without writing, so both instances start from
	// the same state AND the same write counter (the lockstep that
	// made their temp names identical before the fix).
	await a.list('')
	await b.list('')

	const rounds = 30
	const settled = []
	for (let round = 0; round < rounds; round += 1) {
		settled.push(
			await Promise.allSettled([a.set(`a-${round}`, bigValue('a')), b.set(`b-${round}`, bigValue('b'))])
		)
	}

	const rejected = settled.flat().filter((outcome) => outcome.status === 'rejected')
	assert.deepEqual(
		rejected.map((outcome) => String(outcome.reason)),
		[],
		'no concurrent write may reject (before the fix the loser rejected with a raw ENOENT from rename)'
	)
	a.dispose()
	b.dispose()
})

test('HB-755 add.1: concurrent writes from two instances both resolve and no key is lost', async (t) => {
	const dir = await tempDir(t)
	const file = path.join(dir, 'auth.json')
	const a = new SingleFileKeyValueStore(file)
	const b = new SingleFileKeyValueStore(file)
	await a.list('')
	await b.list('')

	const rounds = 30
	const expected = []
	for (let round = 0; round < rounds; round += 1) {
		const keyA = `a-${round}`
		const keyB = `b-${round}`
		// Both writes RESOLVE here (Promise.all, not allSettled): the
		// addendum's failure mode is silent loss despite success.
		await Promise.all([a.set(keyA, bigValue('a')), b.set(keyB, bigValue('b'))])
		expected.push(keyA, keyB)
	}

	// A fresh instance reads only what actually landed on disk.
	const fresh = new SingleFileKeyValueStore(file)
	for (const key of expected) {
		assert.equal(await fresh.get(key), bigValue(key[0]), `key ${key} must survive on disk`)
	}

	const onDisk = JSON.parse(await fs.readFile(file, 'utf8'))
	for (const key of expected) {
		assert.equal(onDisk.entries[key], bigValue(key[0]), `raw file must carry ${key}`)
	}

	a.dispose()
	b.dispose()
	fresh.dispose()
})

test('HB-788: saveRetiredSenderKeyIds caps the collection at 1000 state keys', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const auth = makeAuthStateFromStore(backend)

	for (let i = 0; i <= 1000; i += 1) {
		await auth.signalStore.saveRetiredSenderKeyIds(`g${i}`, [1, 2, 3])
	}

	const persisted = await backend.list('default:retired-sender-key-ids:')
	assert.equal(persisted.length, 1000, 'the persisted collection must be capped at 1000 state keys')
	// Oldest-written first: g0, the first state key saved, is the
	// eviction victim; the just-saved g1000 is never its own victim.
	assert.equal(await auth.signalStore.loadRetiredSenderKeyIds('g0'), undefined)
	assert.deepEqual(await auth.signalStore.loadRetiredSenderKeyIds('g1000'), [1, 2, 3])
	assert.ok(auth.evictionCounts().senderKey >= 1, 'the eviction must be counted under the senderKey kind')
	auth.dispose()
})

test('HB-788: concurrent retired-id saves are serialized — every save lands, cap still holds', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const auth = makeAuthStateFromStore(backend)

	const saves = []
	for (let i = 0; i < 50; i += 1) {
		saves.push(auth.signalStore.saveRetiredSenderKeyIds(`c${i}`, [i]))
	}

	await Promise.all(saves)
	const persisted = await backend.list('default:retired-sender-key-ids:')
	assert.equal(persisted.length, 50)
	for (let i = 0; i < 50; i += 1) {
		assert.deepEqual(await auth.signalStore.loadRetiredSenderKeyIds(`c${i}`), [i])
	}

	auth.dispose()
})
