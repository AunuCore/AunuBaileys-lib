// fix2348 (HB-957 addendum 24): lawful buildStickerPack
// input material — the stickers or emojis arrays, the
// request or ports records, the upload object or its
// uploadMedia function, or the convert, thumbnail, and
// clock ports — carrying a definitive refusal field still
// built and uploaded the pack. Each now refuses
// sticker-pack/invalid-request, the error-only verdict;
// empty refusal fields stay lawful. Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { buildStickerPack } from '../dist/esm/services/sticker-pack.js'
import { webpCanvasSize } from '../dist/esm/services/sticker-exif.js'

const WEBP = new Uint8Array(Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex'))
const sha256 = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
const hasCode = (code) => (err) => err && err.code === code
const EMOJI = '\u{1F600}'
const makeRequest = () => ({
	name: 'P',
	publisher: 'Q',
	stickers: [{ bytes: WEBP, emojis: [EMOJI] }],
	cover: WEBP
})
const makePorts = () => {
	const mediaKey = new Uint8Array(32).fill(9)
	const size = webpCanvasSize(WEBP)
	return {
		upload: {
			uploadMedia: async (bytes, options) => {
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
		thumbnail: async () => ({ bytes: WEBP, width: size.width, height: size.height }),
		nowSeconds: () => 1700000000
	}
}

test('fix2348 control: clean and empty-refusal input still builds the pack', async () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		const request = makeRequest()
		Object.assign(request.stickers, refusal)
		Object.assign(request.stickers[0].emojis, refusal)
		const ports = makePorts()
		Object.assign(ports.upload, refusal)
		Object.assign(ports.upload.uploadMedia, refusal)
		Object.assign(ports.convert, refusal)
		Object.assign(ports.thumbnail, refusal)
		Object.assign(ports.nowSeconds, refusal)
		const input = await buildStickerPack(request, ports)
		assert.equal(input.directPath, '/v/sticker-pack/x')
		assert.equal(input.stickers.length, 1)
	}
})

test('fix2348: definitive arrays, records, and ports refuse invalid-request', async () => {
	for (const refusal of [{ error: 'input failed' }, { acknowledged: false }]) {
		const marks = [
			(request) => Object.assign(request.stickers, refusal),
			(request) => Object.assign(request.stickers[0].emojis, refusal),
			(request) => Object.assign(request, refusal)
		]
		for (const mark of marks) {
			const request = makeRequest()
			mark(request)
			await assert.rejects(() => buildStickerPack(request, makePorts()), hasCode('sticker-pack/invalid-request'))
		}

		const portMarks = [
			(ports) => Object.assign(ports, refusal),
			(ports) => Object.assign(ports.upload, refusal),
			(ports) => Object.assign(ports.upload.uploadMedia, refusal),
			(ports) => Object.assign(ports.convert, refusal),
			(ports) => Object.assign(ports.thumbnail, refusal),
			(ports) => Object.assign(ports.nowSeconds, refusal)
		]
		for (const mark of portMarks) {
			const ports = makePorts()
			mark(ports)
			await assert.rejects(() => buildStickerPack(makeRequest(), ports), hasCode('sticker-pack/invalid-request'))
		}
	}
})

test('fix2348 contrast: error-only input keeps the invalid-request verdict', async () => {
	await assert.rejects(
		() => buildStickerPack({ ...makeRequest(), stickers: { error: 'stickers failed' } }, makePorts()),
		hasCode('sticker-pack/invalid-request')
	)
	await assert.rejects(
		() => buildStickerPack(makeRequest(), { upload: { error: 'upload failed' } }),
		hasCode('sticker-pack/invalid-request')
	)
})
