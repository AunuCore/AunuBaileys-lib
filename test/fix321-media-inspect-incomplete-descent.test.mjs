// fix321-media-inspect-incomplete-descent.test.mjs — batch
// 3.0.21 item 27 (HB-984 addendum 3): an incomplete media record
// at a node closed the inspection — a complete video behind a
// wrapper, or a valid location at the same node, was never
// reached. An incomplete candidate now yields only when nothing
// complete is reachable: the walk continues to the location and
// the descent, and the incomplete verdict stands only as the
// fallback.

import assert from 'node:assert/strict'
import test from 'node:test'

import { inspectMediaDownload } from '../dist/esm/services/media-inspect.js'

const KEY = new Uint8Array(32).fill(7)
const URL = 'https://mmg.whatsapp.net/x'

test('item 27: incomplete media at a node no longer closes the descent to complete media', () => {
	const result = inspectMediaDownload({
		imageMessage: { mediaKey: KEY },
		ephemeralMessage: { message: { videoMessage: { mediaKey: KEY, url: URL, fileSha256: new Uint8Array(32).fill(5) } } }
	})
	assert.equal(result.status, 'ready')
	assert.equal(result.mediaType, 'video')
	assert.equal(result.media.url, URL)
})

test('item 27: incomplete media no longer shadows a valid location at the same node', () => {
	const result = inspectMediaDownload({
		imageMessage: {},
		locationMessage: { degreesLatitude: -6.2, degreesLongitude: 106.8 }
	})
	assert.equal(result.status, 'ready')
	assert.deepEqual(result.location, { degreesLatitude: -6.2, degreesLongitude: 106.8 })
})

test('item 27 controls: with nothing complete reachable the incomplete verdict stands', () => {
	const noLocation = inspectMediaDownload({ imageMessage: { mediaKey: KEY } })
	assert.equal(noLocation.status, 'unavailable')
	assert.equal(noLocation.reason, 'missing-media-location')
	assert.equal(noLocation.mediaType, 'image')
	const noKey = inspectMediaDownload({ imageMessage: {} })
	assert.equal(noKey.reason, 'missing-media-key')
	const complete = inspectMediaDownload({ imageMessage: { mediaKey: KEY, url: URL, fileSha256: new Uint8Array(32).fill(5) } })
	assert.equal(complete.status, 'ready')
	assert.equal(complete.mediaType, 'image')
})
