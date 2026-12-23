// fix1975 (HB-982 addendum 221): buildStickerPack copied
// the cover whole before its cap was judged, and copied
// the thumbnail port's answer whole before its cap was
// judged and the answer discarded. Both caps are judged
// from the intrinsic length before any copy now. The
// trials measure the arrayBuffers delta. Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { buildStickerPack } from '../dist/esm/services/sticker-pack.js'

const MIB = 1024 * 1024
const WEBP = new Uint8Array(
	Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex')
)
const sha256 = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
const arrayBuffers = () => process.memoryUsage().arrayBuffers
const settleGc = () => {
	if (typeof globalThis.gc === 'function') {
		globalThis.gc()
	}
}

const fakeUpload = () => {
	const calls = []
	const mediaKey = new Uint8Array(32).fill(9)
	return {
		calls,
		uploadMedia: async (bytes, options) => {
			calls.push({ bytes, options })
			const key = options.mediaKey ?? mediaKey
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

test('fix1975: an over-cap cover is refused without copying it', async () => {
	const oversize = new Uint8Array(64 * MIB).fill(7)
	settleGc()
	const before = arrayBuffers()
	await assert.rejects(
		buildStickerPack(
			{ name: 'P', publisher: 'Q', stickers: [{ bytes: WEBP }], cover: oversize },
			{ upload: fakeUpload() }
		),
		(err) => err.code === 'sticker-pack/invalid-request'
	)
	const delta = arrayBuffers() - before
	assert.ok(delta < 16 * MIB, `arrayBuffers delta ${delta} suggests the oversize cover was copied`)
})

test('fix1975: an over-cap thumbnail answer is discarded without copying it', async () => {
	const oversize = new Uint8Array(64 * MIB).fill(3)
	settleGc()
	const before = arrayBuffers()
	const input = await buildStickerPack(
		{ name: 'P', publisher: 'Q', stickers: [{ bytes: WEBP }], cover: WEBP },
		{
			upload: fakeUpload(),
			thumbnail: async () => ({ bytes: oversize, height: 252, width: 252 })
		}
	)
	assert.equal(input.thumbnailDirectPath, undefined, 'the pack ships without thumbnail facets')
	const delta = arrayBuffers() - before
	assert.ok(delta < 16 * MIB, `arrayBuffers delta ${delta} suggests the oversize thumbnail was copied`)
})

test('fix1975 control: a lawful pack still builds', async () => {
	const input = await buildStickerPack(
		{ name: 'P', publisher: 'Q', stickers: [{ bytes: WEBP }], cover: WEBP },
		{ upload: fakeUpload() }
	)
	assert.equal(input.stickers.length, 1)
})
