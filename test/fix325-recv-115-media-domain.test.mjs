// Fix 3.0.25 regression tests — HB-974 addenda 51/54:
// the media inspection surfaced a fileLength of 0 as a
// stated length (a zero-byte media is no media at all,
// and downstream length checks trusted it), and it
// surfaced any mimetype string verbatim — 'text/plain'
// on an image, control-laden strings, unbounded lengths
// — where the encoder's domain is the media type's own
// family with an optional token=value parameter. A
// zero fileLength now reads as absent, and the surfaced
// mimetype is the in-domain value or the media type's
// recorded default. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { inspectMediaDownload } from '../dist/esm/services/media-inspect.js'

const validImage = (extra = {}) => ({
	imageMessage: {
		mediaKey: new Uint8Array(32).fill(7),
		directPath: '/mms/image/xyz',
		mimetype: 'image/jpeg',
		fileSha256: new Uint8Array(32).fill(5),
		...extra
	}
})

test('HB-974 add. 51: a fileLength of 0 reads as absent, not as a stated length', () => {
	const result = inspectMediaDownload(validImage({ fileLength: 0 }))
	assert.equal(result.status, 'ready')
	assert.equal(result.media.fileLength, undefined)
})

test('HB-974 add. 51 control: a real fileLength still surfaces', () => {
	const result = inspectMediaDownload(validImage({ fileLength: 1234 }))
	assert.equal(result.media.fileLength, 1234)
})

test('HB-974 add. 54: a foreign-family mimetype surfaces as the media default', () => {
	const result = inspectMediaDownload(validImage({ mimetype: 'text/plain' }))
	assert.equal(result.media.mimetype, 'image/jpeg')
})

test('HB-974 add. 54: a control-laden mimetype surfaces as the media default', () => {
	const result = inspectMediaDownload(validImage({ mimetype: 'image/png\n' }))
	assert.equal(result.media.mimetype, 'image/jpeg')
})

test('HB-974 add. 54: an in-domain mimetype with a parameter surfaces verbatim', () => {
	const result = inspectMediaDownload(validImage({ mimetype: 'image/png; foo=bar' }))
	assert.equal(result.media.mimetype, 'image/png; foo=bar')
})

test('HB-974 add. 54: a missing mimetype surfaces as the media default', () => {
	const image = validImage()
	delete image.imageMessage.mimetype
	const result = inspectMediaDownload(image)
	assert.equal(result.media.mimetype, 'image/jpeg')
})
