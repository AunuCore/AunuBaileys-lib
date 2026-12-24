// fix2403 (HB-957 addendum 27): lawful buildStickerPack
// convert/thumbnail ports and cover/source bytes carrying
// a definitive refusal field were still used — the pack
// built and the thumbnail uploaded. The ports already
// refuse sticker-pack/invalid-request (fix2348); the cover
// now refuses invalid-request and a definitive source is
// an unusable sticker (invalid-sticker when none survive),
// the error-only verdicts. Empty refusal fields stay
// lawful. Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { buildStickerPack } from '../dist/esm/services/sticker-pack.js'
import { webpCanvasSize } from '../dist/esm/services/sticker-exif.js'

const WEBP = new Uint8Array(Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex'))
const sha256 = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
const hasCode = (code) => (err) => err && err.code === code
const makeRequest = () => ({
	name: 'P',
	publisher: 'Q',
	stickers: [{ bytes: new Uint8Array(WEBP), emojis: ['\u{1F600}'] }],
	cover: new Uint8Array(WEBP)
})
const makePorts = (uploads) => {
	const mediaKey = new Uint8Array(32).fill(9)
	const size = webpCanvasSize(WEBP)
	return {
		upload: {
			uploadMedia: async (bytes, options) => {
				if (uploads) {
					uploads.count += 1
				}
				const key = options.mediaKey ?? mediaKey
				return {
					directPath: `/v/${options.mediaType}/x`,
					url: 'https://example.invalid/x',
					mediaKey: key,
					fileSha256: sha256(bytes),
					fileEncSha256: computeMediaEncSha256(key, options.mediaType, bytes)
				}
			}
		},
		convert: async (bytes) => bytes,
		thumbnail: async () => ({ bytes: new Uint8Array(WEBP), width: size.width, height: size.height }),
		nowSeconds: () => 1700000000
	}
}

test('fix2403 control: clean and empty-refusal ports and bytes still build the pack', async () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		const request = makeRequest()
		Object.assign(request.cover, refusal)
		Object.assign(request.stickers[0].bytes, refusal)
		const ports = makePorts()
		Object.assign(ports.convert, refusal)
		Object.assign(ports.thumbnail, refusal)
		const input = await buildStickerPack(request, ports)
		assert.equal(input.directPath, '/v/sticker-pack/x')
		assert.equal(input.thumbnailDirectPath, '/v/thumbnail-sticker-pack/x')
	}
})

test('fix2403: definitive convert and thumbnail ports refuse invalid-request', async () => {
	for (const refusal of [{ error: 'port failed' }, { acknowledged: false }]) {
		for (const mark of [(ports) => Object.assign(ports.convert, refusal), (ports) => Object.assign(ports.thumbnail, refusal)]) {
			const ports = makePorts()
			mark(ports)
			await assert.rejects(() => buildStickerPack(makeRequest(), ports), hasCode('sticker-pack/invalid-request'))
		}
	}
})

test('fix2403: definitive cover bytes refuse invalid-request before upload', async () => {
	for (const refusal of [{ error: 'cover failed' }, { acknowledged: false }, { errors: [{ message: 'cover failed' }] }]) {
		const request = makeRequest()
		Object.assign(request.cover, refusal)
		const uploads = { count: 0 }
		await assert.rejects(
			() => buildStickerPack(request, makePorts(uploads)),
			hasCode('sticker-pack/invalid-request')
		)
		assert.equal(uploads.count, 0)
	}
})

test('fix2403: definitive source bytes are an unusable sticker', async () => {
	for (const refusal of [{ error: 'source failed' }, { acknowledged: false }]) {
		const request = makeRequest()
		Object.assign(request.stickers[0].bytes, refusal)
		const uploads = { count: 0 }
		await assert.rejects(
			() => buildStickerPack(request, makePorts(uploads)),
			hasCode('sticker-pack/invalid-sticker')
		)
		assert.equal(uploads.count, 0)
	}
})

test('fix2403 contrast: error-only cover and source keep their verdicts', async () => {
	const coverOnly = makeRequest()
	coverOnly.cover = { error: 'cover failed' }
	await assert.rejects(() => buildStickerPack(coverOnly, makePorts()), hasCode('sticker-pack/invalid-request'))
	const sourceOnly = makeRequest()
	sourceOnly.stickers = [{ bytes: { error: 'source failed' } }]
	await assert.rejects(() => buildStickerPack(sourceOnly, makePorts()), hasCode('sticker-pack/invalid-sticker'))
})
