// fix2119 (HB-1073 addendum 29): PNG was sniffed and its
// mimetype judged, but the IHDR was never read — absent
// dimensions stamped nothing and a refuted claim stamped
// verbatim, in the image builder and the sticker-pack
// thumbnail probe alike. The IHDR now proves the dimensions
// at both sites. Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { pngImageDimensions } from '../dist/esm/services/media-inspect.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import { buildStickerPack } from '../dist/esm/services/sticker-pack.js'

const KEY = new Uint8Array(32).fill(7)
const sha256 = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
const pngOf = (width, height) => {
	const bytes = new Uint8Array(8 + 4 + 4 + 13 + 4)
	bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
	bytes.set([0x00, 0x00, 0x00, 0x0d], 8)
	bytes.set([...'IHDR'].map((c) => c.charCodeAt(0)), 12)
	const view = new DataView(bytes.buffer)
	view.setUint32(16, width)
	view.setUint32(20, height)
	bytes.set([8, 6, 0, 0, 0], 24)
	return bytes
}
const png = pngOf(640, 480)
const imageWithBytes = (extra = {}) => ({
	image: {
		url: 'https://mmg.whatsapp.net/m/abc',
		mimetype: 'image/png',
		mediaKey: KEY,
		directPath: '/m/abc',
		fileSha256: sha256(png),
		fileEncSha256: computeMediaEncSha256(KEY, 'image', png),
		fileLength: png.length,
		mediaBytes: png,
		...extra
	}
})

test('fix2119: the IHDR proves the dimensions, malformed headers prove nothing', () => {
	assert.deepEqual(pngImageDimensions(png), { width: 640, height: 480 })
	assert.equal(pngImageDimensions(pngOf(0, 480)), undefined, 'a zero width proves nothing')
	assert.equal(pngImageDimensions(new Uint8Array([0x89, 0x50, 0x4e, 0x47])), undefined, 'a truncated PNG proves nothing')
	const notIhdr = pngOf(640, 480)
	notIhdr[12] = 0x58
	assert.equal(pngImageDimensions(notIhdr), undefined, 'a non-IHDR first chunk proves nothing')
})

test('fix2119: absent dimensions stamp the proven IHDR size', () => {
	const parsed = parseMessageProto(buildMessageProto(imageWithBytes()))
	assert.equal(parsed.content.image.width, 640)
	assert.equal(parsed.content.image.height, 480)
	const agreeing = parseMessageProto(buildMessageProto(imageWithBytes({ width: 640, height: 480 })))
	assert.equal(agreeing.content.image.width, 640, 'control: the true claim stands')
})

test('fix2119: a refuted PNG dimension claim refuses structured', () => {
	assert.throws(() => buildMessageProto(imageWithBytes({ width: 1, height: 1 })), (err) => err.code === 'content/invalid-number')
})

test('fix2119: a PNG sticker-pack thumbnail stamps its proven dimensions', async () => {
	const webp = new Uint8Array(Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex'))
	const upload = {
		uploadMedia: async (bytes, options) => {
			const key = options.mediaKey ?? new Uint8Array(32).fill(9)
			return {
				directPath: `/v/${options.mediaType}`,
				url: 'https://example.invalid/x',
				mediaKey: key,
				fileSha256: sha256(bytes),
				fileEncSha256: computeMediaEncSha256(key, options.mediaType, bytes)
			}
		}
	}
	const input = await buildStickerPack(
		{ name: 'P', publisher: 'Q', stickers: [{ bytes: webp }], cover: webp },
		{ upload, thumbnail: async () => ({ bytes: png, width: 640, height: 480 }) }
	)
	assert.equal(input.thumbnailWidth, 640)
	assert.equal(input.thumbnailHeight, 480)
})
