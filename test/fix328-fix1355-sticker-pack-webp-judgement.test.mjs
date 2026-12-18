// fix328-fix1355 — batch 3.0.28 feature-fix (HB-1091,
// run-3010 hunt): the pack builder judged WebP by a
// magic scan — 'ANIM' bytes inside a still sticker's
// payload stamped it animated, and a bare 12-byte RIFF
// header passed as a sticker. Judgement is now the
// tree's chunk parser: a readable canvas is required
// and animation is the VP8X/ANIM verdict.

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

const riffWrap = (chunks) => {
	let bodyLength = 0
	for (const chunk of chunks) {
		bodyLength += chunk.length
	}

	const out = new Uint8Array(12 + bodyLength)
	out.set([0x52, 0x49, 0x46, 0x46], 0)
	new DataView(out.buffer).setUint32(4, 4 + bodyLength, true)
	out.set([0x57, 0x45, 0x42, 0x50], 8)
	let cursor = 12
	for (const chunk of chunks) {
		out.set(chunk, cursor)
		cursor += chunk.length
	}

	return out
}

const vp8lData = (extra = []) => {
	const data = new Uint8Array(6 + extra.length)
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, 7 | (7 << 14), true)
	data.set(extra, 6)
	return data
}

const upload = {
	uploadMedia: async (bytes, options) => {
		const key = new Uint8Array(32).fill(9)
		return {
			directPath: '/v/sticker-pack',
			url: 'https://example.invalid/x',
			mediaKey: key,
			fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()),
			fileEncSha256: computeMediaEncSha256(key, options.mediaType, bytes)
		}
	}
}

test('fix1355: ANIM bytes inside a still payload do not stamp it animated', async () => {
	const stillWithAnimBytes = riffWrap([chunkBytes('VP8L', vp8lData([0x41, 0x4e, 0x49, 0x4d]))])
	const input = await buildStickerPack(
		{ name: 'P', publisher: 'Q', stickers: [{ bytes: stillWithAnimBytes }], cover: riffWrap([chunkBytes('VP8L', vp8lData())]) },
		{ upload }
	)
	assert.equal(input.stickers[0].isAnimated, undefined)
})

test('fix1355: a bare RIFF header is not a sticker; a canvas-less cover refuses', async () => {
	const headerOnly = new Uint8Array([0x52, 0x49, 0x46, 0x46, 4, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])
	await assert.rejects(
		buildStickerPack({ name: 'P', publisher: 'Q', stickers: [{ bytes: headerOnly }], cover: riffWrap([chunkBytes('VP8L', vp8lData())]) }, { upload }),
		/no sticker survived/
	)
	await assert.rejects(
		buildStickerPack({ name: 'P', publisher: 'Q', stickers: [{ bytes: riffWrap([chunkBytes('VP8L', vp8lData())]) }], cover: headerOnly }, { upload }),
		/not a decodable WebP/
	)
})
