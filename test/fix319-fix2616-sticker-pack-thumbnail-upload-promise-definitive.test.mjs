// fix2616 (HB-957 addendum 34): the sticker-pack thumbnail
// upload answered a lawful descriptor inside a Promise
// carrying a definitive refusal field, and the descriptor
// was stamped as the pack thumbnail over a blob the port
// stated had failed to upload. The answer carrier now
// takes the sticker-pack/invalid-upload verdict an
// error-only descriptor takes, with the pack direct path
// riding it; empty refusal spellings stay lawful.
// Fully offline.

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
const thumbnail = async () => ({ bytes: WEBP, width: size.width, height: size.height })
const thumbnailUploadAnswer = (wrap) =>
	fakeUpload((bytes, options, mediaKey) =>
		options.mediaType === 'thumbnail-sticker-pack'
			? wrap(descriptorFor(bytes, options, mediaKey))
			: Promise.resolve(descriptorFor(bytes, options, mediaKey))
	)

for (const [label, extra] of SPELLINGS) {
	test(`fix2616: a lawful thumbnail descriptor in a definitive ${label} upload Promise refuses invalid-upload`, async () => {
		await assert.rejects(
			() =>
				buildStickerPack(request(), {
					upload: thumbnailUploadAnswer((descriptor) => definitivePromise(descriptor, extra)),
					thumbnail
				}),
			(err) => {
				assert.equal(err.code, 'sticker-pack/invalid-upload')
				assert.equal(err.context?.packDirectPath, '/v/sticker-pack/x')
				return true
			}
		)
	})
}

test('fix2616: a lawful thumbnail descriptor in a definitive thenable refuses invalid-upload', async () => {
	await assert.rejects(
		() => buildStickerPack(request(), { upload: thumbnailUploadAnswer((descriptor) => definitiveThenable(descriptor)), thumbnail }),
		hasCode('sticker-pack/invalid-upload')
	)
})

test('fix2616 contrast: an error-only thumbnail descriptor keeps the invalid-upload verdict', async () => {
	await assert.rejects(
		() =>
			buildStickerPack(request(), {
				upload: thumbnailUploadAnswer(() => Promise.resolve({ error: 'upload failed' })),
				thumbnail
			}),
		hasCode('sticker-pack/invalid-upload')
	)
})

test('fix2616 control: empty refusal spellings on the thumbnail upload Promise stay lawful', async () => {
	for (const extra of EMPTY_SPELLINGS) {
		const input = await buildStickerPack(request(), {
			upload: thumbnailUploadAnswer((descriptor) => definitivePromise(descriptor, extra)),
			thumbnail
		})
		assert.equal(input.thumbnailDirectPath, '/v/thumbnail-sticker-pack/x')
	}
})
