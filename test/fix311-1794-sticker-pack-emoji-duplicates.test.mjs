// fix311-1794 — HB-982 addendum 208: 50000 copies of one
// emoji passed the distinct cap and materialised whole
// into the pack input. The snapshot now dedupes during the
// walk under an examined budget (64 x 64). Fully offline.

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

const request = (emojis) => ({
	name: 'Pack',
	publisher: 'Pub',
	stickerPackId: 'pack-1',
	stickers: [{ bytes: webp(8), emojis }],
	cover: webp(2)
})

test('fix1794: 50000 duplicate emojis refuse under the examined budget, no upload', async () => {
	const upload = fakeUpload()
	await assert.rejects(
		() => buildStickerPack(request(new Array(50000).fill('😀')), { upload, nowSeconds: () => 1893456000 }),
		(err) => err.code === 'sticker-pack/invalid-request'
	)
	assert.equal(upload.calls.length, 0)
})

test('fix1794: duplicate emojis dedupe first-wins in the snapshot', async () => {
	const upload = fakeUpload()
	const input = await buildStickerPack(request(['😀', '😀', '🔥', '😀']), {
		upload,
		nowSeconds: () => 1893456000
	})
	assert.deepEqual(input.stickers[0].emojis, ['😀', '🔥'])
})
