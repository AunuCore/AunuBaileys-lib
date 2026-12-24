// fix2084 (HB-633 addendum 12): sticker-pack had a plain
// default mimetype (application/zip) but no domain entry, so a
// complete pack carrying text/html or image/png reported ready
// with that mimetype verbatim. The zip type is its exact domain
// now; anything else substitutes the default, like every other
// bound media type. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { inspectMediaDownload } from '../dist/esm/services/media-inspect.js'

const pack = (mimetype) => ({
	stickerPackMessage: {
		mediaKey: new Uint8Array(32).fill(7),
		directPath: '/mms/sticker-pack/xyz',
		mimetype,
		fileSha256: new Uint8Array(32).fill(5)
	}
})

for (const mimetype of ['text/html', 'image/png', 'application/zipx', 'application/octet-stream']) {
	test(`fix2084: a sticker pack carrying ${mimetype} substitutes the zip default`, () => {
		const result = inspectMediaDownload(pack(mimetype))
		assert.equal(result.status, 'ready')
		assert.equal(result.mediaType, 'sticker-pack')
		assert.equal(result.media.mimetype, 'application/zip')
	})
}

test('fix2084 control: a sticker pack carrying application/zip keeps it', () => {
	const result = inspectMediaDownload(pack('application/zip'))
	assert.equal(result.status, 'ready')
	assert.equal(result.media.mimetype, 'application/zip')
})
