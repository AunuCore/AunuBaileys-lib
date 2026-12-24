// fix2070 (HB-1004 addendum 391): a revoked fetchImpl passed
// the typeof gate and its bind threw raw outside the version
// fetcher's structured boundary. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { fetchLatestWaVersion } from '../dist/esm/client/wa-version.js'

test('fix2070: a revoked fetchImpl rejects session/bad-version-options', async () => {
	const { proxy, revoke } = Proxy.revocable(async () => ({ ok: false, status: 503, text: async () => '' }), {})
	revoke()
	await assert.rejects(fetchLatestWaVersion({ fetchImpl: proxy }), (err) => err.code === 'session/bad-version-options')
})

test('fix2070 control: a string fetchImpl keeps the verdict; a live one falls back to the floor', async () => {
	await assert.rejects(fetchLatestWaVersion({ fetchImpl: 'fetch' }), (err) => err.code === 'session/bad-version-options')
	const latest = await fetchLatestWaVersion({
		fetchImpl: async () => ({ ok: false, status: 503, text: async () => '' })
	})
	assert.equal(latest.isLatest, false)
	assert.ok(Array.isArray(latest.version))
})
