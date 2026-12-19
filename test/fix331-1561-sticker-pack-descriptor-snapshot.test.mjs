// fix331-fix1561 — batch 3.0.31 (HB-1004 addendum 364,
// run-3069): verifyUploadDescriptor read the upload
// descriptor's fields raw and directPath twice — a
// getter answering a valid path to the judgement and
// another string to the return stamped an unvalidated
// locator into the proto, and a throwing getter escaped
// raw. The four fields are now snapshotted once under
// guard; judgement and return share the snapshot.
// Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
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

const sha256 = (b) => new Uint8Array(createHash('sha256').update(b).digest())
const KEY = new Uint8Array(32).fill(9)
const baseReq = () => ({
	name: 'Pack',
	publisher: 'Pub',
	stickerPackId: 'PACK1',
	stickers: [{ bytes: vp8lWebP(8, 8), emojis: ['x'] }],
	cover: vp8lWebP(4, 4)
})

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

test('fix1561: a directPath getter-swap stamps the judged snapshot, never the second read', async () => {
	const up = {
		uploadMedia: async (bytes, options) => {
			let reads = 0
			return {
				get directPath() {
					reads += 1
					return reads === 1 ? '/v/sticker-pack' : 'evil path with spaces'
				},
				mediaKey: KEY,
				fileSha256: sha256(bytes),
				fileEncSha256: computeMediaEncSha256(KEY, options.mediaType, bytes)
			}
		}
	}
	const input = await buildStickerPack(baseReq(), { upload: up })
	assert.equal(input.directPath, '/v/sticker-pack')
	assert.doesNotThrow(() => buildMessageProto({ stickerPack: input }))
})

test('fix1561: a descriptor getter that throws answers sticker-pack/invalid-upload', async () => {
	const up = {
		uploadMedia: async (bytes) => ({
			directPath: '/v/sticker-pack',
			get mediaKey() {
				throw new Error('boom-descriptor')
			},
			fileSha256: sha256(bytes),
			fileEncSha256: new Uint8Array(32)
		})
	}
	await assert.rejects(buildStickerPack(baseReq(), { upload: up }), hasCode('sticker-pack/invalid-upload'))
})

test('fix1561: a descriptor getter answering an invalid first directPath is refused', async () => {
	const up = {
		uploadMedia: async (bytes, options) => {
			let reads = 0
			return {
				get directPath() {
					reads += 1
					return reads === 1 ? 'evil path with spaces' : '/v/sticker-pack'
				},
				mediaKey: KEY,
				fileSha256: sha256(bytes),
				fileEncSha256: computeMediaEncSha256(KEY, options.mediaType, bytes)
			}
		}
	}
	await assert.rejects(buildStickerPack(baseReq(), { upload: up }), hasCode('sticker-pack/invalid-upload'))
})

test('fix1561 control: an honest descriptor builds', async () => {
	const up = {
		uploadMedia: async (bytes, options) => ({
			directPath: '/v/sticker-pack',
			mediaKey: KEY,
			fileSha256: sha256(bytes),
			fileEncSha256: computeMediaEncSha256(KEY, options.mediaType, bytes)
		})
	}
	const input = await buildStickerPack(baseReq(), { upload: up })
	assert.equal(input.directPath, '/v/sticker-pack')
})
