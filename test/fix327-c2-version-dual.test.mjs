// fix327-c2-version-dual.test.mjs — batch 3.0.27 cluster C2 item 84
// (HB-1000 add. 11, fix1150).
//
// The version-store commit chain lived in module state, so a host
// loading both the ESM and CJS copies held two chains over one
// storage: both copies re-read before either write landed, and the
// older version landing last regressed the remembered floor.
// Trials fail without the fix; controls pin valid paths.

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createVersionStore } from '../dist/esm/services/version-store.js'

const require = createRequire(import.meta.url)
const cjs = require('../dist/cjs/services/version-store.js')

// A storage whose writes land only when the test releases them, so
// both copies can be parked between their re-read and their write.
const gatedStorage = () => {
	let text
	const gates = []
	return {
		gates,
		read: async () => text,
		write: (next) =>
			new Promise((resolve) => {
				gates.push(() => {
					text = next
					resolve()
				})
			}),
		text: () => text
	}
}

const settle = async () => {
	for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

test('fix1150 (HB-1000 add. 11): ESM and CJS copies share one commit chain over one storage', async () => {
	const storage = gatedStorage()
	const esmStore = createVersionStore({ storage, fetchLatest: async () => [3, 0, 0] })
	const cjsStore = cjs.createVersionStore({ storage, fetchLatest: async () => [2, 0, 0] })
	const first = esmStore.resolve()
	const second = cjsStore.resolve()
	await settle()
	// Release writes as they arrive: with one shared chain the older
	// commit re-reads the newer floor and never writes its downgrade.
	for (let i = 0; i < 10 && storage.gates.length > 0; i += 1) {
		storage.gates.shift()()
		await settle()
	}
	assert.deepEqual(await first, [3, 0, 0])
	assert.deepEqual(await second, [3, 0, 0], 'the older fetch answers the remembered floor, not its downgrade')
	assert.equal(storage.text(), JSON.stringify({ version: [3, 0, 0] }))
})

test('fix1150 (HB-1000 add. 11): ESM and CJS copies share one chain over one file', async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'fix327-c2-version-'))
	try {
		const file = path.join(dir, 'version.json')
		const esmStore = createVersionStore({ file, fetchLatest: async () => [3, 0, 0] })
		const cjsStore = cjs.createVersionStore({ file, fetchLatest: async () => [2, 0, 0] })
		const [first, second] = await Promise.all([esmStore.resolve(), cjsStore.resolve()])
		assert.deepEqual(first, [3, 0, 0])
		assert.deepEqual(second, [3, 0, 0])
		assert.equal(await readFile(file, 'utf8'), JSON.stringify({ version: [3, 0, 0] }))
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('fix1150 control: two ESM instances over one storage keep the floor', async () => {
	const storage = gatedStorage()
	const first = createVersionStore({ storage, fetchLatest: async () => [3, 0, 0] })
	const second = createVersionStore({ storage, fetchLatest: async () => [2, 0, 0] })
	const firstResolve = first.resolve()
	const secondResolve = second.resolve()
	await settle()
	for (let i = 0; i < 10 && storage.gates.length > 0; i += 1) {
		storage.gates.shift()()
		await settle()
	}
	assert.deepEqual(await firstResolve, [3, 0, 0])
	assert.deepEqual(await secondResolve, [3, 0, 0])
	assert.equal(storage.text(), JSON.stringify({ version: [3, 0, 0] }))
})
