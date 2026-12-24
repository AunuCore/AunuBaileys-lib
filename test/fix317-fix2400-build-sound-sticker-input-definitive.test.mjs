// fix2400 (HB-957 addendum 25): a lawful buildSoundSticker
// upload port, mentions array, or allowedUploadHosts array
// carrying a definitive refusal field still uploaded and
// published the proto. Each now refuses its path's verdict
// (sound-sticker-no-upload for the port, invalid-request
// for the arrays), the error-only verdicts; empty refusal
// fields stay lawful. Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { buildSoundSticker } from '../dist/esm/services/sound-sticker.js'

const KEY = new Uint8Array(32).fill(7)
const sha256 = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
const hasCode = (code) => (err) => err && err.code === code
const concat = (...parts) => {
	const total = parts.reduce((n, p) => n + p.length, 0)
	const buf = new Uint8Array(total)
	let at = 0
	for (const p of parts) {
		buf.set(p, at)
		at += p.length
	}
	return buf
}
const chunkBytes = (fourCC, data) => {
	const buf = new Uint8Array(8 + data.length + (data.length % 2))
	for (let i = 0; i < 4; i++) {
		buf[i] = fourCC.charCodeAt(i)
	}
	new DataView(buf.buffer).setUint32(4, data.length, true)
	buf.set(data, 8)
	return buf
}
const riffWrap = (chunks) => {
	let bodyLength = 0
	for (const chunk of chunks) {
		bodyLength += chunk.length
	}
	const buf = new Uint8Array(12 + bodyLength)
	buf.set([0x52, 0x49, 0x46, 0x46], 0)
	new DataView(buf.buffer).setUint32(4, 4 + bodyLength, true)
	buf.set([0x57, 0x45, 0x42, 0x50], 8)
	let cursor = 12
	for (const chunk of chunks) {
		buf.set(chunk, cursor)
		cursor += chunk.length
	}
	return buf
}
const vp8lWebP = (width, height) => {
	const bits = (width - 1) | ((height - 1) << 14)
	const data = new Uint8Array(6)
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, bits, true)
	return riffWrap([chunkBytes('VP8L', data)])
}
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
	view.setUint32(14, 42, true)
	view.setUint32(18, seq >>> 0, true)
	page[26] = segs.length
	page.set(segs, 27)
	page.set(packet, 27 + segs.length)
	view.setUint32(22, oggCrc(page), true)
	return page
}
const PRESKIP = 312
const opusHead = () => {
	const head = new Uint8Array(19)
	head.set([...'OpusHead'].map((c) => c.charCodeAt(0)), 0)
	head[8] = 1
	head[9] = 1
	head[10] = PRESKIP & 0xff
	head[11] = (PRESKIP >> 8) & 0xff
	new DataView(head.buffer).setUint32(12, 48000, true)
	head[18] = 0
	return head
}
const opusTags = () => {
	const tags = new Uint8Array(16)
	tags.set([...'OpusTags'].map((c) => c.charCodeAt(0)), 0)
	return tags
}
const oggStream = concat(
	oggPage(0x02, 0, 0, opusHead()),
	oggPage(0x00, 0, 1, opusTags()),
	oggPage(0x04, PRESKIP + 960, 2, new Uint8Array([8, 1, 2, 3]))
)
const stickerWebP = vp8lWebP(64, 64)
const MENTION = '628111@s.whatsapp.net'
const makeUpload = (calls) => async (bytes, mediaType) => {
	if (calls) {
		calls.count += 1
	}
	return {
		url: `https://mmg.whatsapp.net/m/${mediaType}-2400`,
		fileSha256: sha256(bytes),
		fileEncSha256: computeMediaEncSha256(KEY, mediaType, bytes),
		mediaKey: KEY,
		directPath: `/m/${mediaType}-2400`
	}
}

test('fix2400 control: clean and empty-refusal input still builds', async () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		const built = await buildSoundSticker(
			Object.assign(makeUpload(), refusal),
			stickerWebP,
			oggStream,
			{ mentions: Object.assign([MENTION], refusal) },
			{ allowedUploadHosts: Object.assign(['mmg.whatsapp.net'], refusal) }
		)
		assert.ok(built.protoBytes.length > 0)
	}
})

test('fix2400: a definitive upload port refuses sound-sticker-no-upload before uploading', async () => {
	for (const refusal of [{ error: 'upload failed' }, { acknowledged: false }, { errors: [{ message: 'upload failed' }] }]) {
		const calls = { count: 0 }
		await assert.rejects(
			() => buildSoundSticker(Object.assign(makeUpload(calls), refusal), stickerWebP, oggStream),
			hasCode('service/sound-sticker-no-upload')
		)
		assert.equal(calls.count, 0)
	}
})

test('fix2400: definitive mentions and allowedUploadHosts refuse invalid-request', async () => {
	for (const refusal of [{ error: 'input failed' }, { acknowledged: false }]) {
		const calls = { count: 0 }
		await assert.rejects(
			() => buildSoundSticker(makeUpload(calls), stickerWebP, oggStream, { mentions: Object.assign([MENTION], refusal) }),
			hasCode('service/invalid-request')
		)
		await assert.rejects(
			() =>
				buildSoundSticker(makeUpload(calls), stickerWebP, oggStream, undefined, {
					allowedUploadHosts: Object.assign(['mmg.whatsapp.net'], refusal)
				}),
			hasCode('service/invalid-request')
		)
		assert.equal(calls.count, 0)
	}
})

test('fix2400 contrast: an error-only upload port keeps the sound-sticker-no-upload verdict', async () => {
	await assert.rejects(
		() => buildSoundSticker({ error: 'upload failed' }, stickerWebP, oggStream),
		hasCode('service/sound-sticker-no-upload')
	)
})
