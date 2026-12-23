// fix1931 (HB-984 addendum 11): media inspection had no
// stickerPack/stickerPackMessage candidate, so a complete
// pack reported missing-media and no media type. Both
// shapes now classify sticker-pack under the same
// completeness discipline. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { getMediaType, inspectMediaDownload } from '../dist/esm/services/media-inspect.js'

const KEY = new Uint8Array(32).fill(9)
const HASH = new Uint8Array(32).fill(5)
const complete = { mediaKey: KEY, directPath: '/v/pack', fileSha256: HASH, fileEncSha256: HASH }

for (const shape of ['stickerPack', 'stickerPackMessage']) {
	test(`fix1931: a complete ${shape} inspects ready as sticker-pack`, () => {
		const verdict = inspectMediaDownload({ [shape]: { ...complete } })
		assert.equal(verdict.status, 'ready')
		assert.equal(verdict.mediaType, 'sticker-pack')
		assert.equal(getMediaType({ [shape]: { ...complete } }), 'sticker-pack')
	})
}

test('fix1931 control: a metadata-only pack stays missing-media, an image still inspects', () => {
	const bare = inspectMediaDownload({ stickerPack: { name: 'pack', publisher: 'someone' } })
	assert.notEqual(bare.status, 'ready', 'no key/location/hash, no download verdict')
	const image = inspectMediaDownload({ imageMessage: { ...complete } })
	assert.equal(image.status, 'ready')
	assert.equal(image.mediaType, 'image')
})
