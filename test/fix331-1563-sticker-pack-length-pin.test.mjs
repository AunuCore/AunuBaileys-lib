// fix331-fix1563 — batch 3.0.31 (HB-982 addendum 191,
// run-3069): the 60-sticker cap read length repeatedly —
// an array answering 1 to the cap reads and 300 to the
// map processed, zipped and uploaded 300 stickers the
// encoder then refused. The count is now pinned from
// one length read and sources are walked by index under
// it, so examined equals pinned by construction.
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

const baseReq = (over = {}) => ({
	name: 'Pack',
	publisher: 'Pub',
	stickerPackId: 'PACK1',
	stickers: [{ bytes: vp8lWebP(8, 8), emojis: ['x'] }],
	cover: vp8lWebP(4, 4),
	...over
})

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

test('fix1563: a length-swap array is walked under its pinned count, never widened', async () => {
	const sources = []
	for (let i = 0; i < 300; i++) {
		sources.push({ bytes: vp8lWebP(8 + (i % 50), 8 + Math.floor(i / 50)) })
	}

	let lengthReads = 0
	const stickersProxy = new Proxy(sources, {
		get(t, p, r) {
			if (p === 'length') {
				lengthReads += 1
				return lengthReads <= 2 ? 1 : 300
			}

			return Reflect.get(t, p, r)
		}
	})
	const up = fakeUpload()
	const input = await buildStickerPack(baseReq({ stickers: stickersProxy }), { upload: up })
	assert.equal(input.stickers.length, 1)
	assert.equal(up.calls.length, 1)
	assert.doesNotThrow(() => buildMessageProto({ stickerPack: input }))
})

test('fix1563: an honest over-cap array refuses before any upload', async () => {
	const sources = []
	for (let i = 0; i < 61; i++) {
		sources.push({ bytes: vp8lWebP(8 + (i % 50), 8 + Math.floor(i / 50)) })
	}

	const up = fakeUpload()
	await assert.rejects(buildStickerPack(baseReq({ stickers: sources }), { upload: up }), hasCode('sticker-pack/invalid-request'))
	assert.equal(up.calls.length, 0)
})

test('fix1563 control: an honest three-sticker pack builds whole', async () => {
	const up = fakeUpload()
	const input = await buildStickerPack(
		baseReq({ stickers: [{ bytes: vp8lWebP(8, 8) }, { bytes: vp8lWebP(9, 8) }, { bytes: vp8lWebP(10, 8) }] }),
		{ upload: up }
	)
	assert.equal(input.stickers.length, 3)
	assert.doesNotThrow(() => buildMessageProto({ stickerPack: input }))
})
