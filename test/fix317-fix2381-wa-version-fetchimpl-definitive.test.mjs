// fix2381 (HB-872 addendum 9): a lawful fetchImpl carrying a
// definitive field was accepted, bound and used to read the
// version. It now refuses bad-version-options unread.

import assert from 'node:assert/strict'
import test from 'node:test'

import { fetchLatestWaWebVersion } from '../dist/esm/client/wa-version.js'

const badOptions = (err) => err.code === 'session/bad-version-options'
const lawfulFetch = (calls) => async () => {
	calls.count += 1
	return new Response('{"client_revision":1056665999}')
}

test('fix2381: definitive fetchImpl refuses and is never called', async () => {
	for (const [field, value] of [['error', 'read failed'], ['acknowledged', false]]) {
		const calls = { count: 0 }
		const fetchImpl = lawfulFetch(calls)
		fetchImpl[field] = value
		await assert.rejects(() => fetchLatestWaWebVersion({ fetchImpl }), badOptions)
		assert.equal(calls.count, 0)
	}
})

test('fix2381 control: plain and empty-field fetchImpl read the version', async () => {
	const calls = { count: 0 }
	const plain = await fetchLatestWaWebVersion({ fetchImpl: lawfulFetch(calls) })
	assert.deepEqual(plain.version, [2, 3000, 1056665999])
	const empty = lawfulFetch(calls)
	empty.error = ''
	empty.acknowledged = true
	const withEmpty = await fetchLatestWaWebVersion({ fetchImpl: empty })
	assert.deepEqual(withEmpty.version, [2, 3000, 1056665999])
})

test('fix2381 contrast: error-only fetchImpl keeps bad-version-options', async () => {
	await assert.rejects(() => fetchLatestWaWebVersion({ fetchImpl: { error: 'read failed' } }), badOptions)
})
