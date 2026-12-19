// fix332-fix1621 — batch 3.0.32 item 53 (HB-1004 addendum 377,
// run-3073): fetchLatestWaVersion resolved its options to
// refuse bad ones, then handed the raw options to both fetchers
// which resolved them again — a fetchImpl getter flipping from
// a valid function to 'x' passed the first verdict, threw
// bad-version-options on the second read inside the fetch
// boundary, and was swallowed into the fallback floor. The
// options now resolve once and the resolved pair drives both
// fetchers.

import assert from 'node:assert/strict'
import test from 'node:test'

import { fetchLatestWaVersion } from '../dist/esm/client/wa-version.js'

const hasCode = (code) => (err) => err && err.code === code

test('fix1621: a flipping fetchImpl getter is judged once and the fetch proceeds', async () => {
	let reads = 0
	const goodFetch = async () => ({ ok: true, status: 200, text: async () => 'x"client_revision":1059000001,y' })
	const options = {
		get fetchImpl() {
			reads += 1
			return reads === 1 ? goodFetch : 'x'
		}
	}
	const latest = await fetchLatestWaVersion(options)
	assert.equal(latest.isLatest, true, 'the first (valid) verdict stands; no second read swallows it')
	assert.deepEqual(latest.version, [2, 3000, 1059000001])
	assert.equal(reads, 1, 'the options resolve exactly once')
})

test('fix1621: a stably bad fetchImpl still refuses structured', async () => {
	await assert.rejects(fetchLatestWaVersion({ fetchImpl: 'x' }), hasCode('session/bad-version-options'))
})

test('fix1621: a stable valid fetchImpl still fetches', async () => {
	const latest = await fetchLatestWaVersion({
		fetchImpl: async () => ({ ok: true, status: 200, text: async () => 'x"client_revision":1059000002,y' })
	})
	assert.equal(latest.isLatest, true)
	assert.deepEqual(latest.version, [2, 3000, 1059000002])
})
