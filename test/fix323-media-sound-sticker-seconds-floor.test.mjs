// fix323-media-sound-sticker-seconds-floor.test.mjs — batch
// 3.0.23 item 49 (HB-1041 addendum 6): an explicit seconds claim
// below the probed duration stamped a false duration. The claim
// must sit in the probed rounding band. Trials fail without the
// fix; controls pin the band edges and the zero-claim reading.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildSoundSticker } from '../dist/esm/services/sound-sticker.js'
import { computeMediaEncSha256 } from '../dist/esm/services/media.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

const chunk = (cc, data) => {
	const out = new Uint8Array(8 + data.length + (data.length % 2))
	for (let i = 0; i < 4; i++) {
		out[i] = cc.charCodeAt(i)
	}
	new DataView(out.buffer).setUint32(4, data.length, true)
	out.set(data, 8)
	return out
}
const vp8lWebP = () => {
	const data = new Uint8Array(6) /* batch 3.0.25 item 210: VP8L data byte past the header */
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, 7 | (7 << 14), true)
	const body = chunk('VP8L', data)
	const out = new Uint8Array(12 + body.length)
	out.set([0x52, 0x49, 0x46, 0x46])
	new DataView(out.buffer).setUint32(4, 4 + body.length, true)
	out.set([0x57, 0x45, 0x42, 0x50], 8)
	out.set(body, 12)
	return out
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
const oggAudio = (packets) => {
	const head = new Uint8Array(19)
	head.set([...'OpusHead'].map((c) => c.charCodeAt(0)), 0)
	head[8] = 1
	head[9] = 1
	head[10] = PRESKIP & 0xff
	head[11] = (PRESKIP >> 8) & 0xff
	new DataView(head.buffer).setUint32(12, 48000, true)
	const tags = new Uint8Array(16)
	tags.set([...'OpusTags'].map((c) => c.charCodeAt(0)), 0)
	const packet = new Uint8Array([(1 << 3) | 0, 1, 2, 3])
	const pages = [oggPage(0x02, 0, 0, head), oggPage(0x00, 0, 1, tags)]
	for (let i = 0; i < packets; i++) {
		pages.push(oggPage(i === packets - 1 ? 0x04 : 0x00, PRESKIP + 960 * (i + 1), 2 + i, packet))
	}
	const out = new Uint8Array(pages.reduce((n, p) => n + p.length, 0))
	let at = 0
	for (const p of pages) {
		out.set(p, at)
		at += p.length
	}
	return out
}

// Batch 3.0.25 amendment (item 76): the enc hash is the
// one this mediaKey produces over the uploaded bytes.
const upload = async (bytes, mediaType) => ({
	url: 'https://mmg.whatsapp.net/v/abc',
	directPath: '/v/abc',
	fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()),
	fileEncSha256: computeMediaEncSha256(new Uint8Array(32), mediaType, bytes),
	mediaKey: new Uint8Array(32)
})

test('item 49: a seconds claim below the probed floor is refused before upload', async () => {
	// 150 packets x 960 samples = exactly 3 seconds.
	const audio = oggAudio(150)
	await assert.rejects(buildSoundSticker(upload, vp8lWebP(), audio, { seconds: 1 }), hasCode('service/invalid-request'))
	await assert.rejects(buildSoundSticker(upload, vp8lWebP(), audio, { seconds: 2 }), hasCode('service/invalid-request'))
	const exact = await buildSoundSticker(upload, vp8lWebP(), audio, { seconds: 3 })
	assert.equal(exact.audio.seconds, 3)
	// The zero claim keeps its established reading: the probed duration.
	const zero = await buildSoundSticker(upload, vp8lWebP(), audio, { seconds: 0 })
	assert.equal(zero.audio.seconds, 3)
	const absent = await buildSoundSticker(upload, vp8lWebP(), audio)
	assert.equal(absent.audio.seconds, 3)
})

test('item 49: the rounding band of a fractional probed duration is honoured', async () => {
	// 125 packets x 960 samples = 2.5 seconds: band [2, 3].
	const audio = oggAudio(125)
	await assert.rejects(buildSoundSticker(upload, vp8lWebP(), audio, { seconds: 1 }), hasCode('service/invalid-request'))
	const floor = await buildSoundSticker(upload, vp8lWebP(), audio, { seconds: 2 })
	assert.equal(floor.audio.seconds, 2)
	const ceil = await buildSoundSticker(upload, vp8lWebP(), audio, { seconds: 3 })
	assert.equal(ceil.audio.seconds, 3)
})
