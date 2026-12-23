// fix1894 (HB-775 addendum 28): resolveFetchOptions
// snapshotted fetchImpl unbound and called it free, so a
// method fetchImpl keeping state on `this` (the options)
// threw on an undefined receiver and the version read fell
// back to the bundled floor. It binds to the options at
// snapshot. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { BUNDLED_WA_VERSION, fetchLatestWaWebVersion } from '../dist/esm/client/wa-version.js'

test('fix1894: a method fetchImpl runs with the host options as this', async () => {
	const revision = BUNDLED_WA_VERSION[2] + 1
	const options = {
		async fetchImpl() {
			this.calls = (this.calls ?? 0) + 1
			return {
				ok: true,
				status: 200,
				text: async () => `{"client_revision":${revision}}`
			}
		}
	}
	const latest = await fetchLatestWaWebVersion(options)
	assert.equal(latest.isLatest, true)
	assert.deepEqual(latest.version, [2, 3000, revision])
	assert.equal(options.calls, 1, 'fetch state landed on the host options')
})

test('fix1894 control: a closure fetchImpl still reads the latest revision', async () => {
	const revision = BUNDLED_WA_VERSION[2] + 1
	let calls = 0
	const latest = await fetchLatestWaWebVersion({
		fetchImpl: async () => {
			calls += 1
			return { ok: true, status: 200, text: async () => `{"client_revision":${revision}}` }
		}
	})
	assert.equal(latest.isLatest, true)
	assert.equal(calls, 1)
})
