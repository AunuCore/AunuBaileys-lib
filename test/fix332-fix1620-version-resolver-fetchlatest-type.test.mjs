// fix332-fix1620 — batch 3.0.32 item 52 (HB-872 addendum 3,
// run-3073): createConnectVersionResolver never checked that
// fetchLatest is a function — fetchLatest: 'x' constructed
// cleanly and every resolve() silently fell back to the bundled
// floor. Wrong-shaped fetchLatest/storage ports now refuse at
// construction with session/bad-version-options.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createConnectVersionResolver } from '../dist/esm/client/wa-version.js'

const hasCode = (code) => (err) => err && err.code === code

test('fix1620: a non-function fetchLatest refuses at construction', () => {
	assert.throws(() => createConnectVersionResolver({ fetchLatest: 'x' }), hasCode('session/bad-version-options'))
	assert.throws(() => createConnectVersionResolver({ fetchLatest: 42 }), hasCode('session/bad-version-options'))
	assert.throws(() => createConnectVersionResolver({ fetchLatest: null }), hasCode('session/bad-version-options'))
})

test('fix1620: a revoked callable fetchLatest refuses at construction', () => {
	const { proxy, revoke } = Proxy.revocable(async () => [2, 3000, 1057000000], {})
	revoke()
	assert.throws(() => createConnectVersionResolver({ fetchLatest: proxy }), hasCode('session/bad-version-options'))
})

test('fix1620: a wrong-shaped storage refuses at construction', () => {
	assert.throws(() => createConnectVersionResolver({ storage: 'x' }), hasCode('session/bad-version-options'))
	assert.throws(() => createConnectVersionResolver({ storage: { read: async () => undefined } }), hasCode('session/bad-version-options'))
})

test('fix1620: a fetched version still resolves through a valid port', async () => {
	const resolver = createConnectVersionResolver({ fetchLatest: async () => [2, 3000, 1057000001] })
	assert.deepEqual(await resolver.resolve(), [2, 3000, 1057000001])
})
