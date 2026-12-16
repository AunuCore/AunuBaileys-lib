// fix325-f-version-store.test.mjs — Batch 3.0.25
// regression tests (group F, store/auth/migration):
// - HB-1000 add. 7: the opportunistic floor repair in
//   remembered() wrote outside the commit chain with a
//   stale snapshot and regressed storage.
// - HB-1000 add. 9: the in-process floor regressed after
//   a rejected persist write (a returned version was not
//   part of the floor).
// - HB-1000 add. 10: the file chain key split hardlink
//   spellings and dangling symlinks into two chains.
// - HB-1004 add. 283: revoked storage/fetch ports passed
//   the typeof verdict at construction.
// - HB-676 add. 131: sanitizeVersion accepted a
//   short-yield iterator ([] poisoned the shared chain).
// - HB-1015 add. 29: a stored version record with a
//   foreign key read as a stored version.
// - HB-729 add. 19: unknown createVersionStore option
//   keys were silently dropped.
// Fully offline.

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createVersionStore } from '../dist/esm/services/version-store.js'

const hasCode = (code) => (err) => err && err.code === code

const memoryStorage = (initial) => {
	let text = initial
	const storage = {
		writes: [],
		read: async () => text,
		write: async (next) => {
			storage.writes.push(next)
			text = next
		},
		text: () => text,
		setText: (next) => {
			text = next
		}
	}
	return storage
}

const revokedFunction = () => {
	const { proxy, revoke } = Proxy.revocable(() => {}, {})
	revoke()
	return proxy
}

test('HB-1004 add.283: revoked storage and fetch ports refuse at construction', () => {
	const good = memoryStorage(undefined)
	assert.throws(
		() => createVersionStore({ storage: { read: revokedFunction(), write: good.write } }),
		hasCode('runtime/version-invalid-options')
	)
	assert.throws(
		() => createVersionStore({ storage: { read: good.read, write: revokedFunction() } }),
		hasCode('runtime/version-invalid-options')
	)
	assert.throws(() => createVersionStore({ storage: good, fetchLatest: revokedFunction() }), hasCode('runtime/version-invalid-options'))
	const store = createVersionStore({ storage: good, fetchLatest: async () => [2, 3000, 1] })
	assert.ok(store, 'live ports still construct')
})

test('HB-729 add.19: unknown version-store option keys refuse', () => {
	const storage = memoryStorage(undefined)
	assert.throws(() => createVersionStore({ storage, portTimeoutMS: -5 }), hasCode('runtime/version-invalid-options'))
	assert.throws(() => createVersionStore({ storag: storage, file: '/tmp/fix325-f-version.json' }), hasCode('runtime/version-invalid-options'))
	assert.throws(() => createVersionStore({ storage, fetchLatst: async () => [1, 0, 0] }), hasCode('runtime/version-invalid-options'))
})

test('HB-676 add.131: a short-yield fetched version refuses instead of poisoning the floor', async () => {
	const storage = memoryStorage(JSON.stringify({ version: [2, 3000, 100] }))
	const shortYield = new Proxy([2, 3000, 200], {
		get(target, property, receiver) {
			if (property === Symbol.iterator) {
				return function* () {
					yield 2
				}
			}

			return Reflect.get(target, property, receiver)
		}
	})
	const store = createVersionStore({ storage, fetchLatest: async () => shortYield })
	await assert.rejects(store.resolve(), hasCode('runtime/version-invalid'))
	assert.deepEqual(await store.remembered(), [2, 3000, 100], 'the remembered floor is untouched')

	const zeroYield = new Proxy([9, 9, 9], {
		get(target, property, receiver) {
			if (property === Symbol.iterator) {
				return function* () {}
			}

			return Reflect.get(target, property, receiver)
		}
	})
	const store2 = createVersionStore({ storage, fetchLatest: async () => zeroYield })
	await assert.rejects(store2.resolve(), hasCode('runtime/version-invalid'))
	assert.deepEqual(await store2.remembered(), [2, 3000, 100], '[] never becomes the floor')
})

test('HB-1015 add.29: a stored version record with a foreign key reads as nothing stored', async () => {
	const storage = memoryStorage(JSON.stringify({ version: [2, 0, 0], foreign: true }))
	const store = createVersionStore({ storage })
	assert.equal(await store.remembered(), undefined)
	storage.setText(JSON.stringify({ version: [2, 0, 0] }))
	assert.deepEqual(await store.remembered(), [2, 0, 0], 'the clean record still reads')
})

test('HB-1000 add.9: a returned version whose write failed stays in the in-process floor', async () => {
	let storedText = JSON.stringify({ version: [2, 3000, 100] })
	let failWrites = true
	const storage = {
		read: async () => storedText,
		write: async (next) => {
			if (failWrites) {
				throw new Error('disk full')
			}

			storedText = next
		}
	}
	let fetchAnswer = [2, 3000, 200]
	const store = createVersionStore({ storage, fetchLatest: async () => fetchAnswer })
	assert.deepEqual(await store.resolve(), [2, 3000, 200], 'the fetched version is returned despite the failed write')
	assert.deepEqual(await store.remembered(), [2, 3000, 200], 'remembered() never drops below a returned version')
	fetchAnswer = [2, 3000, 150]
	assert.deepEqual(await store.resolve(), [2, 3000, 200], 'a later older fetch cannot regress the floor')
	failWrites = false
	await store.remembered()
	assert.equal(JSON.parse(storedText).version[2], 200, 'the pending floor is repaired into storage once writes recover')
})

test('HB-1000 add.7: the opportunistic floor repair cannot regress a concurrent commit', async () => {
	// Build a pending floor: the 200 commit write times
	// out, lands late, is regressed by a second late
	// write, and the chained repair write rejects — the
	// floor (200) is pending over storage at 100. Then a
	// remembered() repair (gated) races a commit of 300:
	// the stale repair must not overwrite the commit.
	let storedText = JSON.stringify({ version: [2, 3000, 100] })
	let writesOf200 = 0
	const storage = {
		read: async () => storedText,
		write: async (next) => {
			const version = JSON.parse(next).version
			if (version[2] === 200) {
				writesOf200 += 1
				if (writesOf200 === 1) {
					// The commit write: lands after the port
					// bound, then a second late write regresses
					// storage under it.
					await new Promise((resolve) => setTimeout(resolve, 150))
					storedText = next
					storedText = JSON.stringify({ version: [2, 3000, 100] })
					return
				}

				if (writesOf200 === 2) {
					// The chained repair write: rejects, so
					// the floor stays pending.
					throw new Error('repair write failed')
				}

				// The opportunistic repair write: gated
				// inside the port bound, so it settles as
				// landed — an unchained repair overwrites
				// the 300 commit that lands while it is in
				// flight and clears the pending flag over
				// the regressed storage.
				await new Promise((resolve) => setTimeout(resolve, 30))
			}

			storedText = next
		}
	}
	let fetchAnswer = [2, 3000, 200]
	const store = createVersionStore({ storage, fetchLatest: async () => fetchAnswer, portTimeoutMs: 50 })
	assert.deepEqual(await store.resolve(), [2, 3000, 200])
	await new Promise((resolve) => setTimeout(resolve, 300))
	assert.equal(JSON.parse(storedText).version[2], 100, 'storage is regressed with the floor pending')

	const rememberedPromise = store.remembered()
	fetchAnswer = [2, 3000, 300]
	const resolved = await store.resolve()
	assert.deepEqual(resolved, [2, 3000, 300])
	await rememberedPromise
	// Settle well past the repair write's gate: an
	// unchained stale repair lands inside this window and
	// regresses storage to 200.
	await new Promise((resolve) => setTimeout(resolve, 200))
	assert.equal(JSON.parse(storedText).version[2], 300, 'storage holds the commit, never the stale repair')
	// A fresh chain over the same bytes (a restart) must
	// remember 300 too — the monotonic floor survives.
	const freshStorage = { read: async () => storedText, write: async () => {} }
	assert.deepEqual(await createVersionStore({ storage: freshStorage }).remembered(), [2, 3000, 300])
})

test('HB-1000 add.10: hardlink spellings share one commit chain and one flight', async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix325-f-version-'))
	try {
		const fileA = path.join(dir, 'a.json')
		const fileB = path.join(dir, 'b.json')
		await fs.writeFile(fileA, JSON.stringify({ version: [2, 3000, 100] }))
		await fs.link(fileA, fileB)
		let fetchCalls = 0
		const fetchLatest = async () => {
			fetchCalls += 1
			await new Promise((resolve) => setTimeout(resolve, 20))
			return [2, 3000, 200]
		}
		const storeA = createVersionStore({ file: fileA, fetchLatest })
		const storeB = createVersionStore({ file: fileB, fetchLatest })
		const [answerA, answerB] = await Promise.all([storeA.resolve(), storeB.resolve()])
		assert.deepEqual(answerA, [2, 3000, 200])
		assert.deepEqual(answerB, [2, 3000, 200])
		assert.equal(fetchCalls, 1, 'the two hardlink spellings share one single-flight')
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

test('HB-1000 add.10: a dangling symlink and its target spelling share one chain', async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix325-f-version-'))
	try {
		const target = path.join(dir, 'target.json')
		const link = path.join(dir, 'link.json')
		await fs.symlink(target, link)
		let fetchCalls = 0
		const fetchLatest = async () => {
			fetchCalls += 1
			await new Promise((resolve) => setTimeout(resolve, 20))
			return [2, 3000, 200]
		}
		const storeLink = createVersionStore({ file: link, fetchLatest })
		const storeTarget = createVersionStore({ file: target, fetchLatest })
		const [answerLink, answerTarget] = await Promise.all([storeLink.resolve(), storeTarget.resolve()])
		assert.deepEqual(answerLink, [2, 3000, 200])
		assert.deepEqual(answerTarget, [2, 3000, 200])
		assert.equal(fetchCalls, 1, 'the dangling symlink and its target share one single-flight')
		assert.deepEqual(JSON.parse(await fs.readFile(target, 'utf8')).version, [2, 3000, 200])
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})
