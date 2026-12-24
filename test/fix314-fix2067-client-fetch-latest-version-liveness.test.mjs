// fix2067 (HB-872 addendum 4): createClient wrapped the
// fetchLatestVersion option without a liveness verdict, so a
// string/revoked option killed version auto-catch silently
// behind the live wrapper. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'

test('fix2067: a non-function fetchLatestVersion refuses at construction', () => {
	assert.throws(
		() => createClient({ url: 'ws://rig.invalid', fetchLatestVersion: 'latest' }),
		(err) => err.code === 'config/bad-client-options'
	)
})

test('fix2067: a revoked fetchLatestVersion refuses at construction', () => {
	const { proxy, revoke } = Proxy.revocable(async () => [2, 3000, 1], {})
	revoke()
	assert.throws(
		() => createClient({ url: 'ws://rig.invalid', fetchLatestVersion: proxy }),
		(err) => err.code === 'config/bad-client-options'
	)
})

test('fix2067 control: a live fetchLatestVersion constructs', async () => {
	const client = createClient({ url: 'ws://rig.invalid', fetchLatestVersion: async () => [2, 3000, 1056665813] })
	await client.dispose()
})
