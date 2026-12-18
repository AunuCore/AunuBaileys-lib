// fix328-fix1353 — batch 3.0.28 feature-fix (HB-1004
// addendum 342, run-3010 hunt): sticker bytes were
// aliased from the caller/port — mutation during a
// later conversion lane split a sticker's sha256 file
// name from the bytes that entered the ZIP. Sources
// are now snapshotted before the first judgement, and
// hashes/ZIP entries ride only the snapshots.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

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

const webp = (seed) => {
	const data = new Uint8Array(6)
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, 7 | (7 << 14), true)
	data[5] = seed
	const chunk = chunkBytes('VP8L', data)
	const out = new Uint8Array(12 + chunk.length)
	out.set([0x52, 0x49, 0x46, 0x46], 0)
	new DataView(out.buffer).setUint32(4, 4 + chunk.length, true)
	out.set([0x57, 0x45, 0x42, 0x50], 8)
	out.set(chunk, 12)
	return out
}

const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex')

test('fix1353: caller mutation during a later lane cannot split name from ZIP entry', async () => {
	const first = webp(1)
	const originalHash = sha256Hex(first)
	let zipBytes
	const input = await buildStickerPack(
		{
			name: 'P',
			publisher: 'Q',
			stickers: [{ bytes: first }, { bytes: new Uint8Array([9, 9, 9]) }, { bytes: new Uint8Array([8, 8]) }, { bytes: new Uint8Array([7]) }, { bytes: webp(2) }],
			cover: webp(3)
		},
		{
			upload: {
				uploadMedia: async (bytes, options) => {
					zipBytes = new Uint8Array(bytes)
					const key = new Uint8Array(32).fill(9)
					return {
						directPath: '/v/sticker-pack',
						url: 'https://example.invalid/x',
						mediaKey: key,
						fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()),
						fileEncSha256: computeMediaEncSha256(key, options.mediaType, bytes)
					}
				}
			},
			convert: async (bytes) => {
				// Mutate the caller's first sticker buffer
				// mid-build (the hunt's aliasing probe).
				first[17] = 0xee
				return webp(bytes[0])
			}
		}
	)
	assert.equal(input.stickers[0].fileName, `${originalHash}.webp`)
	const zipText = new TextDecoder('latin1').decode(zipBytes)
	assert.ok(zipText.includes(`${originalHash}.webp`))
	// The ZIP carries the ORIGINAL first-sticker bytes:
	// its VP8L seed byte (offset 17 in the fixture) is
	// still 1 inside the stored entry, never 0xee.
	const entryAt = zipText.indexOf(`${originalHash}.webp`)
	assert.ok(entryAt > 0)
	assert.notEqual(zipBytes[entryAt + originalHash.length + 5 + 17], 0xee)
})
