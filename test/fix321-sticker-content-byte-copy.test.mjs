// fix321-sticker-content-byte-copy.test.mjs — batch 3.0.21
// item 82 (HB-1004 addendum 190): buildSticker and
// buildSoundSticker returned content sharing the very byte
// arrays of the returned sticker/audio objects, so mutating
// a returned hash rewrote the content the proto bytes were
// built from — the send surface then carried a hash that no
// longer matched the uploaded bytes. Trials fail without
// the fix.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { buildSoundSticker } from '../dist/esm/services/sound-sticker.js'
import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { buildSticker } from '../dist/esm/services/sticker.js'

const sha = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
const KEY32 = new Uint8Array(32).fill(7)
const ENC32 = new Uint8Array(32).fill(11)

// ---- WebP builders -----------------------------------------------------------

const chunk = (fourCC, data) => {
	const out = new Uint8Array(8 + data.length + (data.length % 2))
	out.set([...fourCC].map((c) => c.charCodeAt(0)), 0)
	new DataView(out.buffer).setUint32(4, data.length, true)
	out.set(data, 8)
	return out
}

const webpOf = (chunks) => {
	const body = chunks.reduce((n, c) => n + c.length, 0)
	const out = new Uint8Array(12 + body)
	out.set([0x52, 0x49, 0x46, 0x46], 0)
	new DataView(out.buffer).setUint32(4, 4 + body, true)
	out.set([0x57, 0x45, 0x42, 0x50], 8)
	let at = 12
	for (const c of chunks) {
		out.set(c, at)
		at += c.length
	}

	return out
}

const vp8l = (w, h) => {
	const bits = ((w - 1) | ((h - 1) << 14)) >>> 0
	const data = new Uint8Array(15)
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, bits, true)
	return chunk('VP8L', data)
}

const WEBP = webpOf([vp8l(10, 12)])

// ---- Ogg builders (a 2-second code-0 stream) ---------------------------------

const OGG_CRC_TABLE = (() => {
	const table = new Uint32Array(256)
	for (let i = 0; i < 256; i++) {
		let r = (i << 24) >>> 0
		for (let j = 0; j < 8; j++) {
			r = r & 0x80000000 ? ((r << 1) ^ 0x04c11db7) >>> 0 : (r << 1) >>> 0
		}

		table[i] = r >>> 0
	}

	return table
})()

const oggCrc = (page) => {
	let crc = 0
	for (let i = 0; i < page.length; i++) {
		crc = (((crc << 8) >>> 0) ^ OGG_CRC_TABLE[((crc >>> 24) & 0xff) ^ page[i]]) >>> 0
	}

	return crc >>> 0
}

const oggPage = (headerType, granule, seq, packet) => {
	const page = new Uint8Array(28 + packet.length)
	page.set([0x4f, 0x67, 0x67, 0x53], 0)
	page[5] = headerType
	const view = new DataView(page.buffer)
	view.setBigUint64(6, BigInt(granule), true)
	view.setUint32(14, 42, true)
	view.setUint32(18, seq >>> 0, true)
	page[26] = 1
	page[27] = packet.length
	page.set(packet, 28)
	view.setUint32(22, oggCrc(page), true)
	return page
}

const AUDIO = (() => {
	const head = new Uint8Array(19)
	head.set([...'OpusHead'].map((c) => c.charCodeAt(0)), 0)
	head[8] = 1
	head[9] = 1
	head[10] = 0x38
	head[11] = 0x01
	new DataView(head.buffer).setUint32(12, 48000, true)
	const tags = new Uint8Array(16)
	tags.set([...'OpusTags'].map((c) => c.charCodeAt(0)), 0)
	const pages = [oggPage(0x02, 0, 0, head), oggPage(0x00, 0, 1, tags)]
	for (let i = 0; i < 100; i++) {
		pages.push(oggPage(i === 99 ? 0x04 : 0x00, 312 + 960 * (i + 1), 2 + i, new Uint8Array([8, i & 0xff, 2, 3])))
	}

	return new Uint8Array(pages.flatMap((entry) => [...entry]))
})()

// Batch 3.0.25 amendment (item 76): the upload answers
// the enc hash its mediaKey produces over the bytes it
// received, recorded per media type for the assertions.
const uploadedEnc = {}
const upload = async (bytes, mediaType) => {
	const enc = computeMediaEncSha256(new Uint8Array(KEY32), mediaType ?? 'sticker', bytes)
	uploadedEnc[mediaType ?? 'sticker'] = enc
	return {
		url: 'https://mmg.whatsapp.net/m/abc',
		directPath: '/m/abc',
		fileSha256: sha(bytes),
		fileEncSha256: new Uint8Array(enc),
		mediaKey: new Uint8Array(KEY32)
	}
}

// ---- trials ------------------------------------------------------------------

test('item 82: mutating the returned sticker bytes does not rewrite buildSticker content', async () => {
	const built = await buildSticker(upload, WEBP)
	const contentSha = built.content.sticker.fileSha256
	assert.deepEqual(contentSha, sha(WEBP))
	assert.notEqual(built.sticker.fileSha256, contentSha, 'content carries its own copy')

	built.sticker.fileSha256[0] ^= 0xff
	built.sticker.fileEncSha256[0] ^= 0xff
	built.sticker.mediaKey[0] ^= 0xff
	assert.deepEqual(built.content.sticker.fileSha256, sha(WEBP))
	assert.deepEqual(built.content.sticker.fileEncSha256, uploadedEnc.sticker)
	assert.deepEqual(built.content.sticker.mediaKey, KEY32)

	// And the reverse direction: mutating content leaves the returned sticker alone.
	built.content.sticker.mediaKey[0] ^= 0xff
	assert.equal(built.sticker.mediaKey[0], KEY32[0] ^ 0xff)
})

test('item 82: mutating the returned sound-sticker bytes does not rewrite its content', async () => {
	const built = await buildSoundSticker(upload, WEBP, AUDIO)
	const stickerAudio = built.content.stickerAudio
	assert.notEqual(built.sticker.fileSha256, stickerAudio.sticker.fileSha256)
	assert.notEqual(built.audio.fileSha256, stickerAudio.audio.fileSha256)

	const stickerSha = new Uint8Array(stickerAudio.sticker.fileSha256)
	const audioSha = new Uint8Array(stickerAudio.audio.fileSha256)
	built.sticker.fileSha256[0] ^= 0xff
	built.sticker.mediaKey[0] ^= 0xff
	built.audio.fileSha256[0] ^= 0xff
	built.audio.fileEncSha256[0] ^= 0xff
	built.audio.mediaKey[0] ^= 0xff
	assert.deepEqual(stickerAudio.sticker.fileSha256, stickerSha)
	assert.deepEqual(stickerAudio.sticker.mediaKey, KEY32)
	assert.deepEqual(stickerAudio.audio.fileSha256, audioSha)
	assert.deepEqual(stickerAudio.audio.fileEncSha256, uploadedEnc.ptt ?? uploadedEnc.audio)
	assert.deepEqual(stickerAudio.audio.mediaKey, KEY32)
})
