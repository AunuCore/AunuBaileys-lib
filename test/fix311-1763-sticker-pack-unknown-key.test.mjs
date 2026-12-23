// fix311-1763 — HB-729 addendum 57: typo'd keys on the
// sticker-pack request, ports, or a sticker source were
// silently dropped and the pack built/uploaded without the
// named facet. Unknown keys now refuse before any upload.
// Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { buildStickerPack } from '../dist/esm/services/sticker-pack.js'

const chunkBytes = (tag, data) => {
	const out = new Uint8Array(8 + data.length + (data.length % 2))
	out.set([...tag].map((c) => c.charCodeAt(0)), 0)
	new DataView(out.buffer).setUint32(4, data.length, true)
	out.set(data, 8)
	return out
}

const webp = (width, height = width) => {
	const bits = (width - 1) | ((height - 1) << 14)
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

const fakeUpload = () => {
	const calls = []
	return {
		calls,
		uploadMedia: async (bytes, options) => {
			calls.push({ bytes })
			const mediaKey = options.mediaKey ?? new Uint8Array(32).fill(1)
			return {
				directPath: '/v/sticker-pack/x',
				url: 'https://mmg.whatsapp.net/v/sticker-pack/x',
				mediaKey,
				fileSha256: createHash('sha256').update(bytes).digest(),
				fileEncSha256: computeMediaEncSha256(mediaKey, options.mediaType, bytes),
				fileLength: bytes.byteLength
			}
		}
	}
}

const request = (extra = {}) => ({
	name: 'Pack',
	publisher: 'Pub',
	stickerPackId: 'pack-1',
	stickers: [{ bytes: webp(8), emojis: ['😀'] }],
	cover: webp(2),
	...extra
})

test('fix1763: typo request key beside a valid caption refuses before upload', async () => {
	const upload = fakeUpload()
	await assert.rejects(
		() => buildStickerPack(request({ caption: 'halo', captin: 'halo' }), { upload, nowSeconds: () => 1893456000 }),
		(err) => err.code === 'sticker-pack/invalid-request'
	)
	assert.equal(upload.calls.length, 0)
})

test('fix1763: typo ports key refuses before upload', async () => {
	const upload = fakeUpload()
	await assert.rejects(
		() => buildStickerPack(request(), { upload, thumbail: async () => {}, nowSeconds: () => 1893456000 }),
		(err) => err.code === 'sticker-pack/invalid-request'
	)
	assert.equal(upload.calls.length, 0)
})

test('fix1763: typo sticker source key refuses before upload', async () => {
	const upload = fakeUpload()
	const req = request()
	req.stickers = [{ bytes: webp(8), emojies: ['😀'] }]
	await assert.rejects(
		() => buildStickerPack(req, { upload, nowSeconds: () => 1893456000 }),
		(err) => err.code === 'sticker-pack/invalid-request'
	)
	assert.equal(upload.calls.length, 0)
})

test('fix1763 control: recorded keys still build', async () => {
	const upload = fakeUpload()
	const input = await buildStickerPack(request({ caption: 'halo' }), { upload, nowSeconds: () => 1893456000 })
	assert.equal(input.caption, 'halo')
	assert.equal(upload.calls.length, 1)
})
