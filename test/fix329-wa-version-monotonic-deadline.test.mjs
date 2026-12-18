// fix329-wa-version-monotonic-deadline.test.mjs —
// batch 3.0.29 item 53 (HB-1012 addendum 9, fix1320): the
// wa-version fetch+body deadline ran on Date.now() — a
// forward wall-clock jump zeroed the remaining bound and
// killed a healthy body (bundled floor), a backward jump
// stretched the anti-parking bound by the jump. The
// deadline is monotonic now.
// Fully offline; Date.now is patched per case and always
// restored.

import assert from 'node:assert/strict'
import test from 'node:test'

import { fetchLatestWaWebVersion } from '../dist/esm/client/wa-version.js'

const BODY = '{"client_revision": 1056665813}'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const withJumpedClock = async (jumpMs, run) => {
	const realNow = Date.now
	let offset = 0
	Date.now = () => realNow() + offset
	try {
		return await run(() => {
			offset = jumpMs
		})
	} finally {
		Date.now = realNow
	}
}

test('fix1320: a forward wall-clock jump during the body phase does not kill a healthy body', async () => {
	const result = await withJumpedClock(60_000, async (jump) => {
		const fetchImpl = async () => {
			jump()
			return {
				ok: true,
				status: 200,
				text: async () => {
					await sleep(60)
					return BODY
				}
			}
		}
		return fetchLatestWaWebVersion({ fetchImpl, timeoutMs: 5000 })
	})
	assert.equal(result.isLatest, true, 'the healthy body must still read as latest')
	assert.deepEqual(result.version, [2, 3000, 1056665813])
})

test('fix1320: a backward wall-clock jump does not stretch the bound for a stalled body', async () => {
	const outcome = await withJumpedClock(-3_600_000, async (jump) => {
		const fetchImpl = async () => {
			jump()
			return {
				ok: true,
				status: 200,
				text: () => new Promise(() => {})
			}
		}
		const pending = fetchLatestWaWebVersion({ fetchImpl, timeoutMs: 200 }).then(() => 'settled')
		return Promise.race([pending, sleep(2000).then(() => 'parked')])
	})
	assert.equal(outcome, 'settled', 'the monotonic bound must settle a stalled body')
})

test('fix1320 control: no jump, healthy body reads as latest', async () => {
	const fetchImpl = async () => ({ ok: true, status: 200, text: async () => BODY })
	const result = await fetchLatestWaWebVersion({ fetchImpl, timeoutMs: 5000 })
	assert.equal(result.isLatest, true)
})
