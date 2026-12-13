// Fix 3.0.21 regression tests — HB-1000 addendum 4: a VersionStore
// write that timed out still landed late and regressed the
// remembered version (3.0.0 back to 2.0.0). The port bound limited
// the wait, not the landing, so the abandoned write overwrote the
// newer commit that followed it.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createVersionStore } from '../dist/esm/services/version-store.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('HB-1000 add. 4: a timed-out write landing late does not regress the remembered version', async () => {
	let text
	let writeCount = 0
	const storage = {
		read: async () => text,
		write: async (value) => {
			writeCount += 1
			// The first write is slow: it lands well past the port
			// bound, after the second commit has already persisted.
			if (writeCount === 1) {
				await sleep(80)
			}

			text = value
		}
	}
	const answers = [[2, 0, 0], [3, 0, 0]]
	const store = createVersionStore({
		storage,
		fetchLatest: async () => answers.shift(),
		portTimeoutMs: 20
	})

	assert.deepEqual(await store.resolve(), [2, 0, 0])
	assert.deepEqual(await store.resolve(), [3, 0, 0])
	// Let the abandoned first write land (and any repair settle).
	await sleep(200)
	assert.deepEqual(await store.remembered(), [3, 0, 0], 'the late 2.0.0 write regressed the memory')
	assert.deepEqual(JSON.parse(text), { version: [3, 0, 0] }, 'storage itself must hold the newer version')
})

test('HB-1000 add. 4 control: an in-bound write persists without repair churn', async () => {
	let text
	let writeCount = 0
	const store = createVersionStore({
		storage: {
			read: async () => text,
			write: async (value) => {
				writeCount += 1
				text = value
			}
		},
		fetchLatest: async () => [3, 0, 0],
		portTimeoutMs: 1_000
	})

	assert.deepEqual(await store.resolve(), [3, 0, 0])
	await sleep(30)
	assert.equal(writeCount, 1)
	assert.deepEqual(await store.remembered(), [3, 0, 0])
})
