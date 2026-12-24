// fix2188 (HB-957 addendum 15): sticker-pack port answers
// carrying a definitive refusal field — the upload
// descriptor, converted bytes, the thumbnail record or
// its bytes — still built the pack and installed the
// thumbnail facet. The descriptor now refuses
// invalid-upload, refused conversions are unusable
// stickers, and a refused thumbnail takes the soft
// no-thumbnail degradation. Fully offline.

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

const fakeUpload = (extra = {}) => {
	const mediaKey = new Uint8Array(32).fill(9)
	return {
		uploadMedia: async (bytes, options) => {
			const key = options.mediaKey ?? mediaKey
			return {
				directPath: `/v/${options.mediaType}/x`,
				url: 'https://example.invalid/x',
				mediaKey: key,
				fileSha256: sha256(bytes),
				fileEncSha256: computeMediaEncSha256(key, options.mediaType, bytes),
				...extra
			}
		}
	}
}
const withRefusal = (bytes) => {
	const refused = new Uint8Array(bytes)
	refused.error = 'conversion failed'
	return refused
}

for (const [label, extra] of [
	['error', { error: 'upload failed' }],
	['acknowledged-false', { acknowledged: false }]
]) {
	test(`fix2188: a pack upload descriptor with ${label} refuses invalid-upload`, async () => {
		await assert.rejects(
			() => buildStickerPack(request(), { upload: fakeUpload(extra) }),
			hasCode('sticker-pack/invalid-upload')
		)
	})
}

test('fix2188 contrast: an error-only upload answer keeps the invalid-upload verdict', async () => {
	await assert.rejects(
		() => buildStickerPack(request(), { upload: { uploadMedia: async () => ({ error: 'upload failed' }) } }),
		hasCode('sticker-pack/invalid-upload')
	)
})

test('fix2188: converted bytes carrying a refusal are an unusable sticker, not pack material', async () => {
	const input = await buildStickerPack(request([{ bytes: WEBP }, { bytes: new Uint8Array([1, 2, 3]) }]), {
		upload: fakeUpload(),
		convert: async () => withRefusal(WEBP)
	})
	assert.equal(input.stickers.length, 1, 'the refused conversion is skipped, the clean sticker builds')
})

test('fix2188: a refused thumbnail record or bytes ships the pack without thumbnail facets', async () => {
	const size = webpCanvasSize(WEBP)
	for (const thumbnail of [
		async () => ({ bytes: WEBP, width: size.width, height: size.height, error: 'thumbnail failed' }),
		async () => ({ bytes: withRefusal(WEBP), width: size.width, height: size.height }),
		async () => ({ error: 'thumbnail failed' })
	]) {
		const input = await buildStickerPack(request(), { upload: fakeUpload(), thumbnail })
		assert.equal(input.thumbnailDirectPath, undefined)
		assert.equal(input.directPath, '/v/sticker-pack/x')
	}
})

test('fix2188 control: clean ports build the pack with its thumbnail', async () => {
	const size = webpCanvasSize(WEBP)
	const input = await buildStickerPack(request(), {
		upload: fakeUpload({ error: '', errors: [], acknowledged: true }),
		thumbnail: async () => ({ bytes: WEBP, width: size.width, height: size.height })
	})
	assert.equal(input.directPath, '/v/sticker-pack/x')
	assert.equal(input.thumbnailDirectPath, '/v/thumbnail-sticker-pack/x')
})
