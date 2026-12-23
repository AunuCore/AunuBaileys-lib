// fix310-1738-stickeraudio-sound-link-judgement.test.mjs —
// HB-957 addendum 9 (batch 3.1.0 item 69, LOW): the
// stickerAudio builder judged only the hex shape of the
// soundSha256 claim. The EXIF sound-sha256 inside the
// sticker bytes was never compared to the audio bytes the
// builder also held, so a sticker linked to audio A
// encoded beside audio B (and a sticker with no EXIF link
// at all encoded as a sound sticker). The builder now
// judges the link: EXIF, claim and audio hash must agree
// wherever the bytes are held.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { computeSoundSha256, stampSoundSha256IntoWebP } from '../dist/esm/services/sound-sticker.js'
import { readSoundSha256FromWebP } from '../dist/esm/services/sticker-exif.js'

const sha256 = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
const KEY = new Uint8Array(32).fill(0x33)

const concat = (...parts) => {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
	let at = 0
	for (const p of parts) {
		out.set(p, at)
		at += p.length
	}
	return out
}
const chunkBytes = (fourCC, data) => {
	const out = new Uint8Array(8 + data.length + (data.length % 2))
	out.set(new TextEncoder().encode(fourCC), 0)
	new DataView(out.buffer).setUint32(4, data.length, true)
	out.set(data, 8)
	return out
}
const riffWrap = (chunks) => {
	const body = concat(new TextEncoder().encode('WEBP'), ...chunks)
	const out = new Uint8Array(8 + body.length)
	out.set(new TextEncoder().encode('RIFF'), 0)
	new DataView(out.buffer).setUint32(4, body.length, true)
	out.set(body, 8)
	return out
}
const vp8lWebP = (width, height) => {
	const bits = ((width - 1) | ((height - 1) << 14)) >>> 0
	const data = new Uint8Array(6)
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, bits, true)
	return riffWrap([chunkBytes('VP8L', data)])
}
const OGG_CRC_TABLE = (() => {
	const table = new Uint32Array(256)
	for (let i = 0; i < 256; i++) {
		let r = i << 24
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
const oggPage = (headerType, granule, seq, serial, packet) => {
	const segs = []
	let rem = packet.length
	while (rem >= 255) {
		segs.push(255)
		rem -= 255
	}
	segs.push(rem)
	const page = new Uint8Array(27 + segs.length + packet.length)
	page.set([0x4f, 0x67, 0x67, 0x53], 0)
	page[5] = headerType
	const view = new DataView(page.buffer)
	view.setBigUint64(6, BigInt(granule), true)
	view.setUint32(14, serial, true)
	view.setUint32(18, seq >>> 0, true)
	page[26] = segs.length
	page.set(segs, 27)
	page.set(packet, 27 + segs.length)
	view.setUint32(22, oggCrc(page), true)
	return page
}
const makeOggOpus = (serial) => {
	const head = new Uint8Array(19)
	head.set([...'OpusHead'].map((c) => c.charCodeAt(0)), 0)
	head[8] = 1
	head[9] = 1
	head[10] = 0x38
	head[11] = 0x01
	new DataView(head.buffer).setUint32(12, 48000, true)
	const tags = new Uint8Array(16)
	tags.set([...'OpusTags'].map((c) => c.charCodeAt(0)), 0)
	return concat(
		oggPage(0x02, 0, 0, serial, head),
		oggPage(0x00, 0, 1, serial, tags),
		oggPage(0x04, 1272, 2, serial, new Uint8Array([8, 1, 2, 3]))
	)
}
const descriptor = (bytes, mediaType, mimetype, extra = {}) => ({
	url: 'https://mmg.whatsapp.net/m/abc',
	mimetype,
	fileSha256: sha256(bytes),
	fileEncSha256: computeMediaEncSha256(KEY, mediaType, bytes),
	mediaKey: KEY,
	fileLength: bytes.length,
	directPath: '/m/abc',
	mediaBytes: bytes,
	...extra
})

const audioA = makeOggOpus(42)
const audioB = makeOggOpus(43)
const hashA = computeSoundSha256(audioA)
const hashB = computeSoundSha256(audioB)
const stickerLinkedA = stampSoundSha256IntoWebP(vp8lWebP(512, 512), hashA)
const stickerNoExif = vp8lWebP(512, 512)

const stickerAudioContent = (stickerBytes, audioBytes, claim) => ({
	stickerAudio: {
		sticker: descriptor(stickerBytes, 'sticker', 'image/webp'),
		audio: descriptor(audioBytes, 'audio', 'audio/ogg; codecs=opus', { ptt: true }),
		soundSha256: claim
	}
})

test('fixture: the stamped sticker reads back hash A', () => {
	assert.equal(readSoundSha256FromWebP(stickerLinkedA), hashA)
	assert.notEqual(hashA, hashB)
	assert.equal(readSoundSha256FromWebP(stickerNoExif), undefined)
})

test('control: a matched sticker/audio pair encodes', () => {
	assert.ok(buildMessageProto(stickerAudioContent(stickerLinkedA, audioA, hashA)).length > 0)
})

test('a sticker linked to audio A beside audio B is refused', () => {
	assert.throws(
		() => buildMessageProto(stickerAudioContent(stickerLinkedA, audioB, hashA)),
		(err) => err.code === 'content/invalid-sound-sticker'
	)
})

test('a claim naming another audio is refused', () => {
	assert.throws(
		() => buildMessageProto(stickerAudioContent(stickerLinkedA, audioA, hashB)),
		(err) => err.code === 'content/invalid-sound-sticker'
	)
})

test('a sticker without the EXIF sound link is refused as a sound sticker', () => {
	assert.throws(
		() => buildMessageProto(stickerAudioContent(stickerNoExif, audioA, hashA)),
		(err) => err.code === 'content/invalid-sound-sticker'
	)
})

test('control: a locator-only build without held bytes still encodes', () => {
	const locatorOnly = (bytes, mediaType, mimetype, extra = {}) => {
		const { mediaBytes, ...rest } = descriptor(bytes, mediaType, mimetype, extra)
		return rest
	}
	const content = {
		stickerAudio: {
			sticker: locatorOnly(stickerLinkedA, 'sticker', 'image/webp'),
			audio: locatorOnly(audioA, 'audio', 'audio/ogg; codecs=opus', { ptt: true }),
			soundSha256: hashA
		}
	}
	assert.ok(buildMessageProto(content).length > 0)
})
