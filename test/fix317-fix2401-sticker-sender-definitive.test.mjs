// fix2401 (HB-975 addendum 118): a lawful sendSticker /
// sendSoundSticker sender record, or its send function,
// carrying a definitive refusal field was accepted — the
// upload landed and send was called. Each now refuses its
// no-sender verdict before any upload, the error-only
// verdict; empty refusal fields stay lawful. Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { sendSoundSticker } from '../dist/esm/services/sound-sticker.js'
import { sendSticker } from '../dist/esm/services/sticker.js'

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


const JID = '628111@s.whatsapp.net'
const makeSender = (sent) => ({
	send: async () => {
		sent.count += 1
	}
})

test('fix2401 control: clean and empty-refusal senders still send', async () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		const sent = { count: 0 }
		const sender = makeSender(sent)
		Object.assign(sender, refusal)
		Object.assign(sender.send, refusal)
		const built = await sendSticker(sender, JID, stickerWebP, makeUpload())
		assert.ok(built.protoBytes.length > 0)
		const sentSound = { count: 0 }
		const soundSender = makeSender(sentSound)
		Object.assign(soundSender, refusal)
		Object.assign(soundSender.send, refusal)
		const builtSound = await sendSoundSticker(soundSender, JID, stickerWebP, oggStream, makeUpload())
		assert.ok(builtSound.protoBytes.length > 0)
		assert.equal(sent.count, 1)
		assert.equal(sentSound.count, 1)
	}
})

test('fix2401: a definitive sender record or send function refuses no-sender before upload', async () => {
	for (const refusal of [{ error: 'sender failed' }, { acknowledged: false }, { errors: [{ message: 'sender failed' }] }]) {
		for (const mark of [
			(sender) => Object.assign(sender, refusal),
			(sender) => Object.assign(sender.send, refusal)
		]) {
			const sent = { count: 0 }
			const uploads = { count: 0 }
			const sender = makeSender(sent)
			mark(sender)
			await assert.rejects(
				() => sendSticker(sender, JID, stickerWebP, makeUpload(uploads)),
				hasCode('service/sticker-no-sender')
			)
			const soundSender = makeSender(sent)
			mark(soundSender)
			await assert.rejects(
				() => sendSoundSticker(soundSender, JID, stickerWebP, oggStream, makeUpload(uploads)),
				hasCode('service/sound-sticker-no-sender')
			)
			assert.equal(sent.count, 0)
			assert.equal(uploads.count, 0)
		}
	}
})

test('fix2401 contrast: error-only senders keep the no-sender verdicts', async () => {
	await assert.rejects(
		() => sendSticker({ error: 'sender failed' }, JID, stickerWebP, makeUpload()),
		hasCode('service/sticker-no-sender')
	)
	await assert.rejects(
		() => sendSoundSticker({ error: 'sender failed' }, JID, stickerWebP, oggStream, makeUpload()),
		hasCode('service/sound-sticker-no-sender')
	)
})
