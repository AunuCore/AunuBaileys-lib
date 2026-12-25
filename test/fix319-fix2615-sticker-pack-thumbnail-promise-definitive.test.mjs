// fix2615 (HB-957 addendum 33): the sticker-pack thumbnail
// port answered a lawful thumbnail record inside a
// Promise carrying a definitive refusal field, and the
// thumbnail was installed and uploaded. The answer
// carrier now takes the soft degradation a definitive
// thumbnail record takes: the pack ships without
// thumbnail facets and no thumbnail upload is attempted;
// empty refusal spellings stay lawful. Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { buildStickerPack } from '../dist/esm/services/sticker-pack.js'
import { webpCanvasSize } from '../dist/esm/services/sticker-exif.js'

const WEBP = new Uint8Array(
	Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex')
)
const sha256 = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
const hasCode = (code) => (err) => err && err.code === code
const request = (stickers = [{ bytes: WEBP }]) => ({ name: 'P', publisher: 'Q', stickers, cover: WEBP })
const descriptorFor = (bytes, options, mediaKey) => {
	const key = options.mediaKey ?? mediaKey
	return {
		directPath: `/v/${options.mediaType}/x`,
		url: 'https://example.invalid/x',
		mediaKey: key,
		fileSha256: sha256(bytes),
		fileEncSha256: computeMediaEncSha256(key, options.mediaType, bytes)
	}
}
const fakeUpload = (answer) => {
	const mediaKey = new Uint8Array(32).fill(9)
	return {
		uploadMedia: (bytes, options) => (answer ? answer(bytes, options, mediaKey) : Promise.resolve(descriptorFor(bytes, options, mediaKey)))
	}
}
const definitivePromise = (value, extra) => Object.assign(Promise.resolve(value), extra)
const definitiveThenable = (value) => ({
	error: 'port failed',
	then: (onFulfilled) => onFulfilled(value)
})
const SPELLINGS = [
	['error', { error: 'port failed' }],
	['acknowledged-false', { acknowledged: false }],
	['errors-envelope', { errors: ['port failed'] }]
]
const EMPTY_SPELLINGS = [
	{ error: 0, errors: [], acknowledged: true },
	{ error: '', errors: [], acknowledged: true }
]

const size = webpCanvasSize(WEBP)
const thumbnailRecord = () => ({ bytes: WEBP, width: size.width, height: size.height })

for (const [label, extra] of SPELLINGS) {
	test(`fix2615: a lawful thumbnail in a definitive ${label} Promise ships without thumbnail facets`, async () => {
		let uploads = 0
		const input = await buildStickerPack(request(), {
			upload: fakeUpload((bytes, options, mediaKey) => {
				uploads += 1
				return Promise.resolve(descriptorFor(bytes, options, mediaKey))
			}),
			thumbnail: () => definitivePromise(thumbnailRecord(), extra)
		})
		assert.equal(input.thumbnailDirectPath, undefined)
		assert.equal(input.directPath, '/v/sticker-pack/x')
		assert.equal(uploads, 1, 'no thumbnail upload is attempted')
	})
}

test('fix2615: a lawful thumbnail in a definitive thenable ships without thumbnail facets', async () => {
	const input = await buildStickerPack(request(), {
		upload: fakeUpload(),
		thumbnail: () => definitiveThenable(thumbnailRecord())
	})
	assert.equal(input.thumbnailDirectPath, undefined)
	assert.equal(input.directPath, '/v/sticker-pack/x')
})

test('fix2615 contrast: a definitive thumbnail record keeps the soft degradation', async () => {
	const input = await buildStickerPack(request(), {
		upload: fakeUpload(),
		thumbnail: async () => ({ ...thumbnailRecord(), error: 'thumbnail failed' })
	})
	assert.equal(input.thumbnailDirectPath, undefined)
	assert.equal(input.directPath, '/v/sticker-pack/x')
})

test('fix2615 control: empty refusal spellings on the thumbnail Promise stay lawful', async () => {
	for (const extra of EMPTY_SPELLINGS) {
		const input = await buildStickerPack(request(), {
			upload: fakeUpload(),
			thumbnail: () => definitivePromise(thumbnailRecord(), extra)
		})
		assert.equal(input.thumbnailDirectPath, '/v/thumbnail-sticker-pack/x')
	}
})
