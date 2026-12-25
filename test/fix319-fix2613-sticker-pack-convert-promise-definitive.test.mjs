// fix2613 (HB-957 addendum 31): the sticker-pack convert
// port answered lawful WebP bytes inside a Promise
// carrying a definitive refusal field, and the converted
// sticker was bundled and uploaded. The answer carrier
// now takes the sticker-pack/invalid-sticker verdict
// definitive converted bytes take (the sticker is
// unusable, so a lone converted sticker leaves no
// survivor); empty refusal spellings stay lawful.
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

const convertibleRequest = () => request([{ bytes: new Uint8Array([1, 2, 3]) }])

for (const [label, extra] of SPELLINGS) {
	test(`fix2613: lawful WebP in a definitive ${label} convert Promise refuses invalid-sticker`, async () => {
		await assert.rejects(
			() => buildStickerPack(convertibleRequest(), { upload: fakeUpload(), convert: () => definitivePromise(new Uint8Array(WEBP), extra) }),
			hasCode('sticker-pack/invalid-sticker')
		)
	})
}

test('fix2613: lawful WebP in a definitive thenable refuses invalid-sticker', async () => {
	await assert.rejects(
		() => buildStickerPack(convertibleRequest(), { upload: fakeUpload(), convert: () => definitiveThenable(new Uint8Array(WEBP)) }),
		hasCode('sticker-pack/invalid-sticker')
	)
})

test('fix2613 contrast: converted bytes carrying a refusal keep the invalid-sticker verdict', async () => {
	const refused = new Uint8Array(WEBP)
	refused.error = 'conversion failed'
	await assert.rejects(
		() => buildStickerPack(convertibleRequest(), { upload: fakeUpload(), convert: async () => refused }),
		hasCode('sticker-pack/invalid-sticker')
	)
})

test('fix2613 control: empty refusal spellings on the convert Promise stay lawful', async () => {
	for (const extra of EMPTY_SPELLINGS) {
		const input = await buildStickerPack(convertibleRequest(), {
			upload: fakeUpload(),
			convert: () => definitivePromise(new Uint8Array(WEBP), extra)
		})
		assert.equal(input.stickers.length, 1)
		assert.equal(input.directPath, '/v/sticker-pack/x')
	}
})
