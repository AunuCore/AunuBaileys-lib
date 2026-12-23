// fix1781 (HB-1000 addendum 12): a poisoned remembered version made
// the connect resolver call the raw fetch port a second time,
// outside the store's settle bound — a port that never settles on
// the second call parked resolve() forever. The implausible branch
// spends the fetch verdict the store already obtained.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createConnectVersionResolver } from '../dist/esm/client/wa-version.js'

test('fix1781: poisoned memory resolves from the first fetch verdict, one fetch per resolve', async () => {
	let memory = JSON.stringify({ version: [2, 3000, 4000000000] })
	let fetchCalls = 0
	const resolver = createConnectVersionResolver({
		storage: {
			read: async () => memory,
			write: async (text) => {
				memory = text
			}
		},
		fetchLatest: () => {
			fetchCalls += 1
			if (fetchCalls > 1) {
				return new Promise(() => {})
			}

			return Promise.resolve([2, 3000, 1056665900])
		}
	})
	const settled = await Promise.race([
		resolver.resolve().then((version) => ({ version })),
		new Promise((resolve) => setTimeout(() => resolve({ version: undefined }), 1000))
	])
	assert.deepEqual(settled.version, [2, 3000, 1056665900], 'resolve settles with the fetched version')
	assert.equal(fetchCalls, 1, 'the implausible branch does not fetch again')
})
