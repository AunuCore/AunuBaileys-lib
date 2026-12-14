// fix321-sound-sticker-seconds-gate.test.mjs — batch 3.0.21
// item 87 (HB-1041 addendum 4): the sound-sticker seconds
// gate compared maxSeconds only against an explicit seconds
// claim, never against the probed duration it stamped — a
// 2-second audio built happily under maxSeconds:1 — and an
// explicit seconds:0 stamped a false 0 duration onto real
// audio. Trials fail without the fix.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildSoundSticker } from '../dist/esm/services/sound-sticker.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const sha = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
const KEY32 = new Uint8Array(32).fill(7)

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

const AUDIO_2S = (() => {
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

const mkUpload = (counter) => async (bytes) => {
	counter.uploads += 1
	return { url: 'https://mmg.whatsapp.net/m/abc', directPath: '/m/abc', fileSha256: sha(bytes), mediaKey: new Uint8Array(KEY32) }
}

// ---- trials ------------------------------------------------------------------

test('item 87: maxSeconds binds the probed duration, not only an explicit claim', async () => {
	const counter = { uploads: 0 }
	await assert.rejects(
		() => buildSoundSticker(mkUpload(counter), WEBP, AUDIO_2S, { maxSeconds: 1 }),
		hasCode('service/invalid-request')
	)
	assert.equal(counter.uploads, 0, 'the cap refuses before any upload')

	// An explicit claim inside the cap does not rescue an over-cap audio.
	await assert.rejects(
		() => buildSoundSticker(mkUpload(counter), WEBP, AUDIO_2S, { seconds: 1, maxSeconds: 1 }),
		hasCode('service/invalid-request')
	)
	assert.equal(counter.uploads, 0)
})

test('item 87: an explicit seconds:0 stamps the probed duration, never 0', async () => {
	const counter = { uploads: 0 }
	const built = await buildSoundSticker(mkUpload(counter), WEBP, AUDIO_2S, { seconds: 0 })
	assert.equal(built.audio.seconds, 2)
	assert.equal(built.content.stickerAudio.audio.seconds, 2)
})

test('item 87 controls: claims inside the probed duration and cap still build', async () => {
	const counter = { uploads: 0 }
	const probed = await buildSoundSticker(mkUpload(counter), WEBP, AUDIO_2S, { maxSeconds: 2 })
	assert.equal(probed.audio.seconds, 2)

	// HB-1041 addendum 6 (batch 3.0.23 item 49) amended this
	// control: a positive claim below the probed floor (1 on a
	// 2-second audio) is now a false duration and is refused;
	// the in-band claim is the exact probed duration.
	await assert.rejects(
		() => buildSoundSticker(mkUpload(counter), WEBP, AUDIO_2S, { seconds: 1, maxSeconds: 5 }),
		hasCode('service/invalid-request')
	)
	const claimed = await buildSoundSticker(mkUpload(counter), WEBP, AUDIO_2S, { seconds: 2, maxSeconds: 5 })
	assert.equal(claimed.audio.seconds, 2)

	// A claim past the probed duration is still refused (addendum 2).
	await assert.rejects(
		() => buildSoundSticker(mkUpload(counter), WEBP, AUDIO_2S, { seconds: 3 }),
		hasCode('service/invalid-request')
	)
})
