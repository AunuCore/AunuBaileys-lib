// fix2123 (HB-982 addendum 250): sticker sources were
// snapshotted whole with no pre-copy cap and handed entire
// to the conversion port; only the post-conversion 1 MiB
// cap judged anything, and the converted answer was copied
// before that cap. Sources now cap pre-snapshot (cover
// bound) and conversions cap before the copy. Offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { buildStickerPack } from '../dist/esm/services/sticker-pack.js'

const MIB = 1024 * 1024
const WEBP = new Uint8Array(Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex'))
const sha256 = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())

const fakeUpload = () => {
	const mediaKey = new Uint8Array(32).fill(9)
	return {
		uploadMedia: async (bytes, options) => {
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

test('fix2123: an 8 MiB non-WebP source never reaches the conversion port', async () => {
	const convertInputs = []
	const input = await buildStickerPack(
		{ name: 'P', publisher: 'Q', stickers: [{ bytes: WEBP }, { bytes: new Uint8Array(8 * MIB).fill(7) }], cover: WEBP },
		{
			upload: fakeUpload(),
			convert: async (bytes) => {
				convertInputs.push(bytes.length)
				return WEBP
			}
		}
	)
	assert.equal(input.stickers.length, 1, 'the over-cap source is skipped, the pack still builds')
	assert.deepEqual(convertInputs, [], 'the conversion port never saw the over-cap source')
})

test('fix2123: an over-cap conversion is refused before it is copied', async () => {
	const oversize = new Uint8Array(64 * MIB).fill(3)
	if (typeof globalThis.gc === 'function') globalThis.gc()
	const before = process.memoryUsage().arrayBuffers
	const input = await buildStickerPack(
		{ name: 'P', publisher: 'Q', stickers: [{ bytes: WEBP }, { bytes: new Uint8Array([1, 2, 3]) }], cover: WEBP },
		{ upload: fakeUpload(), convert: async () => oversize }
	)
	assert.equal(input.stickers.length, 1, 'the over-cap conversion is skipped')
	const delta = process.memoryUsage().arrayBuffers - before
	assert.ok(delta < 16 * MIB, `arrayBuffers delta ${delta} suggests the oversize conversion was copied`)
})

test('fix2123 control: a small non-WebP source still converts and lands', async () => {
	const convertInputs = []
	const input = await buildStickerPack(
		{ name: 'P', publisher: 'Q', stickers: [{ bytes: new Uint8Array([9, 9, 9]) }], cover: WEBP },
		{
			upload: fakeUpload(),
			convert: async (bytes) => {
				convertInputs.push(bytes.length)
				return WEBP
			}
		}
	)
	assert.equal(input.stickers.length, 1)
	assert.deepEqual(convertInputs, [3])
})
