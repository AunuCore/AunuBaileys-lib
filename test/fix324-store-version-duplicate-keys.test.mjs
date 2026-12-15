// fix324-store-version-duplicate-keys.test.mjs — Batch
// 3.0.24 regression tests (group F, store/auth/migration):
// - HB-1015 add. 26: VersionStore parsed the stored text
//   with a plain JSON.parse — a duplicate "version" key
//   resolved last-wins, so {"version":[2,0],"version":[9,9]}
//   remembered [9,9]. The duplicate-key scanner the
//   auth-state stores apply now runs before the parse; a
//   duplicate reads as nothing stored.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createVersionStore } from '../dist/esm/services/version-store.js'

const storeReading = (text) =>
	createVersionStore({
		storage: {
			read: async () => text,
			write: async () => undefined
		},
		portTimeoutMs: 5000
	})

test('HB-1015 add.26: a duplicate version key reads as nothing stored', async () => {
	assert.equal(await storeReading('{"version":[2,0],"version":[9,9]}').remembered(), undefined)
})

test('HB-1015 add.26: an escaped duplicate version key reads as nothing stored', async () => {
	assert.equal(await storeReading('{"version":[2,0],"vers\\u0069on":[9,9]}').remembered(), undefined)
})

test('HB-1015 add.26: control — a single version key still reads', async () => {
	assert.deepEqual(await storeReading('{"version":[2,3000,9]}').remembered(), [2, 3000, 9])
})
