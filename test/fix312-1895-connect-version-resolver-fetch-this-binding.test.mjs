// fix1895 (HB-775 addendum 29): createConnectVersionResolver
// snapshotted fetchLatest unbound and called it free in the
// wrapper, so a method fetchLatest keeping state on `this`
// (the resolver options) threw and resolution fell back to
// the bundled floor. It binds to the options at snapshot.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { BUNDLED_WA_VERSION, createConnectVersionResolver } from '../dist/esm/client/wa-version.js'

test('fix1895: a method fetchLatest runs with the resolver options as this', async () => {
	const revision = BUNDLED_WA_VERSION[2] + 1
	const options = {
		async fetchLatest() {
			this.calls = (this.calls ?? 0) + 1
			return [2, 3000, revision]
		}
	}
	const resolver = createConnectVersionResolver(options)
	assert.deepEqual(await resolver.resolve(), [2, 3000, revision])
	assert.equal(options.calls, 1, 'fetch state landed on the resolver options')
})

test('fix1895 control: a closure fetchLatest still resolves the fetched version', async () => {
	const revision = BUNDLED_WA_VERSION[2] + 1
	let calls = 0
	const resolver = createConnectVersionResolver({
		fetchLatest: async () => {
			calls += 1
			return [2, 3000, revision]
		}
	})
	assert.deepEqual(await resolver.resolve(), [2, 3000, revision])
	assert.equal(calls, 1)
})
