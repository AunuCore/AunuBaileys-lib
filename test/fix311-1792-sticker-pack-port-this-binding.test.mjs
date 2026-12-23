// fix311-1792 — HB-775 addendum 3: sticker-pack
// convert/thumbnail/nowSeconds ports were snapshotted
// without binding, so method ports using `this` received
// undefined and their failure was swallowed as a skipped
// sticker. Ports now bind to the ports object. Offline.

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
				directPath: `/v/${options.mediaType}/x`,
				url: 'https://mmg.whatsapp.net/v/x',
				mediaKey,
				fileSha256: createHash('sha256').update(bytes).digest(),
				fileEncSha256: computeMediaEncSha256(mediaKey, options.mediaType, bytes),
				fileLength: bytes.byteLength
			}
		}
	}
}

test('fix1792: method convert/thumbnail/nowSeconds ports run with ports as this', async () => {
	const seen = { convert: 0, thumbnail: 0, nowSeconds: 0 }
	const ports = {
		upload: fakeUpload(),
		async convert() {
			if (this !== ports) {
				throw new Error('convert lost its owner')
			}

			seen.convert += 1
			return webp(8)
		},
		async thumbnail() {
			if (this !== ports) {
				throw new Error('thumbnail lost its owner')
			}

			seen.thumbnail += 1
			return { bytes: webp(2), height: 2, width: 2 }
		},
		nowSeconds() {
			if (this !== ports) {
				throw new Error('nowSeconds lost its owner')
			}

			seen.nowSeconds += 1
			return 1893456000
		}
	}
	const input = await buildStickerPack(
		{
			name: 'Pack',
			publisher: 'Pub',
			stickerPackId: 'pack-1',
			stickers: [{ bytes: new Uint8Array([1, 2, 3, 4]) }],
			cover: new Uint8Array([5, 6, 7, 8])
		},
		ports
	)
	assert.equal(input.stickers.length, 1)
	assert.equal(input.mediaKeyTimestamp, 1893456000)
	assert.ok(input.thumbnailDirectPath, 'thumbnail facet landed')
	assert.ok(seen.convert >= 2, 'cover and sticker converted through the bound port')
	assert.equal(seen.thumbnail, 1)
	assert.equal(seen.nowSeconds, 1)
})
