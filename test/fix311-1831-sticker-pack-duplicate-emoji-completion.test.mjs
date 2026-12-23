// fix311-1831 — HB-795 addendum 134: two byte-identical
// sticker sources, the first without emojis and the second
// with, deduped to one entry that lost the emojis. The
// duplicate now completes undeclared facets before it is
// dropped. Fully offline.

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

const fakeUpload = () => ({
	uploadMedia: async (bytes, options) => {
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
})

const build = (stickers) =>
	buildStickerPack(
		{ name: 'Pack', publisher: 'Pub', stickerPackId: 'pack-1', stickers, cover: webp(2) },
		{ upload: fakeUpload(), nowSeconds: () => 1893456000 }
	)

test('fix1831: sparse-then-emojis duplicate keeps the emojis', async () => {
	const same = webp(8)
	const input = await build([{ bytes: same }, { bytes: same, emojis: ['😀'] }])
	assert.equal(input.stickers.length, 1)
	assert.deepEqual(input.stickers[0].emojis, ['😀'])
})

test('fix1831 control: emojis-then-sparse keeps the emojis', async () => {
	const same = webp(8)
	const input = await build([{ bytes: same, emojis: ['😀'] }, { bytes: same }])
	assert.equal(input.stickers.length, 1)
	assert.deepEqual(input.stickers[0].emojis, ['😀'])
})
