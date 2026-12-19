// fix331-fix1562 — batch 3.0.31 (HB-974 addendum 80,
// run-3069): sticker-pack thumbnail dimensions had no
// ceiling and no binding to the thumbnail bytes — a
// port answering garbage bytes with dimensions past
// uint32 stamped both into the wire, where a conformant
// parser truncates them mod 2^32. Dimensions now take
// the uint32 pixel domain and are bound to the header
// the bytes prove (JPEG SOF or WebP canvas) before the
// second upload; an unproven thumbnail stays a soft
// failure. Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import { buildStickerPack } from '../dist/esm/services/sticker-pack.js'

const chunkBytes = (fourCC, data) => {
	const out = new Uint8Array(8 + data.length + (data.length % 2))
	for (let i = 0; i < 4; i++) {
		out[i] = fourCC.charCodeAt(i)
	}

	new DataView(out.buffer).setUint32(4, data.length, true)
	out.set(data, 8)
	return out
}

const vp8lWebP = (w = 8, h = 8) => {
	const bits = (w - 1) | ((h - 1) << 14)
	const data = new Uint8Array(6)
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, bits, true)
	const chunk = chunkBytes('VP8L', data)
	const out = new Uint8Array(12 + chunk.length)
	out.set([0x52, 0x49, 0x46, 0x46], 0)
	new DataView(out.buffer).setUint32(4, 4 + chunk.length, true)
	out.set([0x57, 0x45, 0x42, 0x50], 8)
	out.set(chunk, 12)
	return out
}

// Minimal JPEG: SOI + SOF0 (252x252) + EOI.
const jpeg252 = new Uint8Array([
	0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0xfc, 0x00, 0xfc, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9
])

const sha256 = (b) => new Uint8Array(createHash('sha256').update(b).digest())
const KEY = new Uint8Array(32).fill(9)

const fakeUpload = () => {
	const calls = []
	return {
		calls,
		uploadMedia: async (bytes, options) => {
			calls.push(options.mediaType)
			const key = options.mediaKey ?? KEY
			return {
				directPath: `/v/${options.mediaType}`,
				url: 'https://example.invalid/x',
				mediaKey: key,
				fileSha256: sha256(bytes),
				fileEncSha256: computeMediaEncSha256(key, options.mediaType, bytes)
			}
		}
	}
}

const baseReq = () => ({
	name: 'Pack',
	publisher: 'Pub',
	stickerPackId: 'PACK1',
	stickers: [{ bytes: vp8lWebP(8, 8), emojis: ['x'] }],
	cover: vp8lWebP(4, 4)
})

test('fix1562: garbage thumbnail bytes with over-uint32 dimensions stamp nothing and upload once', async () => {
	const up = fakeUpload()
	const input = await buildStickerPack(baseReq(), {
		upload: up,
		thumbnail: async () => ({ bytes: new Uint8Array([1, 2, 3]), height: 4294967296, width: 4294967297 })
	})
	assert.equal(input.thumbnailHeight, undefined)
	assert.equal(input.thumbnailWidth, undefined)
	assert.equal(input.thumbnailDirectPath, undefined)
	assert.equal(up.calls.length, 1)
})

test('fix1562: garbage thumbnail bytes with in-domain dimensions still stamp nothing', async () => {
	const up = fakeUpload()
	const input = await buildStickerPack(baseReq(), {
		upload: up,
		thumbnail: async () => ({ bytes: new Uint8Array([1, 2, 3]), height: 252, width: 252 })
	})
	assert.equal(input.thumbnailHeight, undefined)
	assert.equal(up.calls.length, 1)
})

test('fix1562: dimensions contradicting the JPEG header stamp nothing', async () => {
	const up = fakeUpload()
	const input = await buildStickerPack(baseReq(), {
		upload: up,
		thumbnail: async () => ({ bytes: jpeg252, height: 100, width: 252 })
	})
	assert.equal(input.thumbnailHeight, undefined)
	assert.equal(up.calls.length, 1)
})

test('fix1562 control: a JPEG header proving the stated dimensions stamps and round-trips', async () => {
	const up = fakeUpload()
	const input = await buildStickerPack(baseReq(), {
		upload: up,
		thumbnail: async () => ({ bytes: jpeg252, height: 252, width: 252 })
	})
	assert.equal(input.thumbnailHeight, 252)
	assert.equal(input.thumbnailWidth, 252)
	assert.equal(up.calls.length, 2)
	const parsed = parseMessageProto(buildMessageProto({ stickerPack: input }))
	assert.equal(parsed.content.stickerPack.thumbnailHeight, 252)
	assert.equal(parsed.content.stickerPack.thumbnailWidth, 252)
})

test('fix1562 control: a WebP canvas proving the stated dimensions stamps', async () => {
	const up = fakeUpload()
	const input = await buildStickerPack(baseReq(), {
		upload: up,
		thumbnail: async () => ({ bytes: vp8lWebP(64, 48), height: 48, width: 64 })
	})
	assert.equal(input.thumbnailHeight, 48)
	assert.equal(input.thumbnailWidth, 64)
	assert.equal(up.calls.length, 2)
})
