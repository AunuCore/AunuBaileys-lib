// fix328-fix1352 — batch 3.0.28 feature-fix (HB-957
// addendum 7, run-3010 hunt): the sticker-pack builder
// stamped upload descriptors verbatim — a port
// answering another blob's hashes minted a pack no
// receiver could download, and NaN thumbnail dimensions
// were stamped until the encoder refused after both
// uploads. Descriptors are now verified against the
// bytes before anything is stamped.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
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

const webp = () => {
	const data = new Uint8Array(6)
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, 7 | (7 << 14), true)
	const chunk = chunkBytes('VP8L', data)
	const out = new Uint8Array(12 + chunk.length)
	out.set([0x52, 0x49, 0x46, 0x46], 0)
	new DataView(out.buffer).setUint32(4, 4 + chunk.length, true)
	out.set([0x57, 0x45, 0x42, 0x50], 8)
	out.set(chunk, 12)
	return out
}

const sha256 = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
// fix1562 (HB-974 addendum 80): thumbnail bytes with a
// readable JPEG SOF header proving 252x252.
const jpeg252 = () =>
	new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0xfc, 0x00, 0xfc, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9])
const request = () => ({ name: 'P', publisher: 'Q', stickers: [{ bytes: webp() }], cover: webp() })
const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

const uploadWith = (mutate) => ({
	uploadMedia: async (bytes, options) => {
		const key = options.mediaKey ?? new Uint8Array(32).fill(9)
		const descriptor = {
			directPath: `/v/${options.mediaType}`,
			url: 'https://example.invalid/x',
			mediaKey: key,
			fileSha256: sha256(bytes),
			fileEncSha256: computeMediaEncSha256(key, options.mediaType, bytes)
		}
		return mutate(descriptor, options)
	}
})

test('fix1352: a descriptor naming another blob is refused', async () => {
	await assert.rejects(
		buildStickerPack(request(), { upload: uploadWith((d) => ({ ...d, fileSha256: new Uint8Array(32).fill(1) })) }),
		hasCode('sticker-pack/invalid-upload')
	)
	await assert.rejects(
		buildStickerPack(request(), { upload: uploadWith((d) => ({ ...d, fileEncSha256: new Uint8Array(32).fill(2) })) }),
		hasCode('sticker-pack/invalid-upload')
	)
	await assert.rejects(
		buildStickerPack(request(), { upload: uploadWith((d) => ({ ...d, mediaKey: new Uint8Array(16) })) }),
		hasCode('sticker-pack/invalid-upload')
	)
	await assert.rejects(
		buildStickerPack(request(), { upload: uploadWith((d) => ({ ...d, directPath: 'not a path' })) }),
		hasCode('sticker-pack/invalid-upload')
	)
})

test('fix1352: NaN thumbnail dimensions never reach the encoder or the second upload', async () => {
	let uploads = 0
	const upload = uploadWith((d) => {
		uploads += 1
		return d
	})
	const input = await buildStickerPack(request(), {
		upload,
		thumbnail: async () => ({ bytes: new Uint8Array([0xff, 0xd8]), height: Number.NaN, width: 252 })
	})
	// The dimension judgement refuses before the
	// thumbnail upload; the pack ships facet-less
	// (the recorded non-fatal thumbnail shape).
	assert.equal(uploads, 1)
	assert.equal(input.thumbnailHeight, undefined)
})

test('fix1352: a mismatched thumbnail hash surfaces with the pack attached', async () => {
	await assert.rejects(
		buildStickerPack(request(), {
			upload: uploadWith((d, options) =>
				options.mediaType === 'thumbnail-sticker-pack' ? { ...d, fileSha256: new Uint8Array(32).fill(3) } : d
			),
			thumbnail: async () => ({ bytes: jpeg252(), height: 252, width: 252 })
		}),
		(err) => hasCode('sticker-pack/invalid-upload')(err) && err.context?.packDirectPath === '/v/sticker-pack'
	)
})

test('fix1352: an over-cap thumbnail is refused before its upload', async () => {
	let uploads = 0
	const input = await buildStickerPack(request(), {
		upload: uploadWith((d) => {
			uploads += 1
			return d
		}),
		thumbnail: async () => ({ bytes: new Uint8Array(256 * 1024 + 1), height: 252, width: 252 })
	})
	assert.equal(uploads, 1)
	assert.equal(input.thumbnailDirectPath, undefined)
})

test('fix1352 control: verified descriptors build', async () => {
	const input = await buildStickerPack(request(), {
		upload: uploadWith((d) => d),
		thumbnail: async () => ({ bytes: jpeg252(), height: 252, width: 252 })
	})
	assert.equal(input.thumbnailDirectPath, '/v/thumbnail-sticker-pack')
})
