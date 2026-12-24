// fix2190 (HB-984 addendum 12): a stored message carrying
// a definitive refusal field — on the top record, a
// wrapper, the media slot, or its credential bytes —
// still inspected ready with a media type. The refused
// candidate now falls like incomplete media: unavailable
// with no type, while a clean sibling still wins. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { getMediaType, inspectMediaDownload } from '../dist/esm/services/media-inspect.js'

const KEY = new Uint8Array(32).fill(7)
const HASH = new Uint8Array(32).fill(3)
const slot = (extra = {}) => ({
	mediaKey: KEY,
	directPath: '/v/image/abc',
	fileSha256: HASH,
	mimetype: 'image/jpeg',
	...extra
})
const withRefusal = (bytes) => {
	const refused = new Uint8Array(bytes)
	refused.error = 'inspect failed'
	return refused
}

for (const [label, input] of [
	['top-record-error', { error: 'inspect failed', imageMessage: slot() }],
	['top-record-acknowledged-false', { acknowledged: false, imageMessage: slot() }],
	['content-error', { content: { error: 'inspect failed', image: slot() } }],
	['slot-error', { imageMessage: slot({ error: 'inspect failed' }) }],
	['media-key-bytes-error', { imageMessage: slot({ mediaKey: withRefusal(KEY) }) }],
	['wrapper-error', { viewOnceMessage: { error: 'inspect failed', message: { imageMessage: slot() } } }]
]) {
	test(`fix2190: a message with ${label} inspects unavailable with no media type`, () => {
		const inspection = inspectMediaDownload(input)
		assert.equal(inspection.status, 'unavailable')
		assert.equal(inspection.reason, 'missing-media')
		assert.equal(inspection.mediaType, undefined)
		assert.equal(getMediaType(input), undefined)
	})
}

test('fix2190 contrast: an error-only record keeps the missing-media verdict', () => {
	const inspection = inspectMediaDownload({ error: 'inspect failed' })
	assert.equal(inspection.status, 'unavailable')
	assert.equal(inspection.reason, 'missing-media')
	assert.equal(getMediaType({ error: 'inspect failed' }), undefined)
})

test('fix2190 control: clean and empty-refusal messages still inspect ready', () => {
	for (const input of [
		{ imageMessage: slot() },
		{ error: '', errors: [], acknowledged: true, imageMessage: slot({ error: '' }) }
	]) {
		const inspection = inspectMediaDownload(input)
		assert.equal(inspection.status, 'ready')
		assert.equal(inspection.reason, 'ready')
		assert.equal(inspection.mediaType, 'image')
		assert.equal(getMediaType(input), 'image')
	}
})

test('fix2190: a clean sibling candidate wins over a refused one', () => {
	const input = {
		imageMessage: slot({ error: 'inspect failed' }),
		videoMessage: slot({ mimetype: 'video/mp4' })
	}
	const inspection = inspectMediaDownload(input)
	assert.equal(inspection.status, 'ready')
	assert.equal(inspection.mediaType, 'video')
	assert.equal(getMediaType(input), 'video')
})
