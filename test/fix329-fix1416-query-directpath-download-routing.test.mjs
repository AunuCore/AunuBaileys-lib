// fix1416 (HB-878 addendum 31): download-side mirrors judge
// server-issued directPaths with the query-aware predicate.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { inspectMediaDownload } from '../dist/esm/services/media-inspect.js'

const record = (directPath) => ({
	content: {
		image: {
			directPath,
			mimetype: 'image/jpeg',
			mediaKey: new Uint8Array(32).fill(7),
			fileSha256: new Uint8Array(32).fill(3),
			fileEncSha256: new Uint8Array(32).fill(4),
			fileLength: 100
		}
	}
})

test('fix1416: inspector accepts a server directPath carrying auth query', () => {
	const verdict = inspectMediaDownload(record('/v/t62.7118-24/abc?ccb=11-4&oh=xyz&oe=65F0'))
	assert.equal(verdict.status, 'ready')
})

test('fix1416: inspector still rejects smuggled query shapes', () => {
	for (const bad of ['/v/x?ccb=%2e%2e', '/v/x?ccb=a b', '/v/x?', '/v/x#frag']) {
		const verdict = inspectMediaDownload(record(bad))
		assert.notEqual(verdict.status, 'ready', bad)
	}
})
