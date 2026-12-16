// fix321-media-inspect-filelength-range.test.mjs — batch 3.0.21
// item 29 (HB-974 addendum 29): the inspector accepted any
// non-negative safe-integer fileLength — 9e15 rode into a ready
// verdict, incoherent with the downloader's own 1 GiB ceiling.
// A fileLength past the download ceiling is now omitted from
// the verdict, like a wrong-length hash; the media itself still
// inspects ready.

import assert from 'node:assert/strict'
import test from 'node:test'

import { inspectMediaDownload } from '../dist/esm/services/media-inspect.js'

const KEY = new Uint8Array(32).fill(7)
const GIB = 1024 * 1024 * 1024
const withLength = (fileLength) =>
	inspectMediaDownload({ imageMessage: { mediaKey: KEY, directPath: '/v/a', fileLength, fileSha256: new Uint8Array(32).fill(5) } })

test('item 29: a fileLength past the 1 GiB download ceiling is omitted', () => {
	const astronomical = withLength(9e15)
	assert.equal(astronomical.status, 'ready')
	assert.equal(astronomical.media.fileLength, undefined)
	assert.equal(withLength(GIB + 1).media.fileLength, undefined)
})

test('item 29 controls: in-range lengths still ride, the ceiling itself stands', () => {
	assert.equal(withLength(1234).media.fileLength, 1234)
	assert.equal(withLength(GIB).media.fileLength, GIB)
	// Batch 3.0.25 amendment (item 115, HB-1042 addendum 21):
	// the fileLength domain is now [1, ceiling] — a zero
	// claim is out of domain and is not carried, so this
	// fixture asserts the new contract instead of 0.
	assert.equal(withLength(0).media.fileLength, undefined)
	assert.equal(withLength(1).media.fileLength, 1)
})
