// fix2137 (HB-676 addendum 256): sendSoundSticker read a
// definitive record ack ({acknowledged:false} or a
// non-empty error) as landed, resolving over both uploaded
// blobs with no signal. It now refuses
// sound-sticker-send-failed with the built sound sticker
// riding the verdict; void/plain/empty-error records stay
// lawful and a throwing field getter refuses structured.
// Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { sendSoundSticker } from '../dist/esm/services/sound-sticker.js'

const CHAT = '628111@s.whatsapp.net'
const WEBP = new Uint8Array(
	Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex')
)
const KEY = new Uint8Array(32).fill(7)
const sha256 = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())

// A minimal Ogg/Opus stream the sound-sticker builder accepts
// (the fix310-1695 fixture shape, trimmed to one page pair).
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
const opusHead = () => {
	const head = new Uint8Array(19)
	head.set([...'OpusHead'].map((c) => c.charCodeAt(0)), 0)
	head[8] = 1
	head[9] = 1
	head[10] = 312 & 0xff
	head[11] = (312 >> 8) & 0xff
	new DataView(head.buffer).setUint32(12, 48000, true)
	return head
}
const opusTags = () => {
	const vendor = new TextEncoder().encode('aunucore-test')
	const tags = new Uint8Array(8 + 4 + vendor.length + 4)
	tags.set([...'OpusTags'].map((c) => c.charCodeAt(0)), 0)
	new DataView(tags.buffer).setUint32(8, vendor.length, true)
	tags.set(vendor, 12)
	return tags
}
const concat = (...parts) => {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
	let at = 0
	for (const part of parts) {
		out.set(part, at)
		at += part.length
	}
	return out
}
// One 20 ms audio packet past the pre-skip: granule 312 + 960.
const oggStream = concat(
	oggPage(2, 0, 0, opusHead()),
	oggPage(0, 0, 1, opusTags()),
	oggPage(4, 312 + 960, 2, new Uint8Array([0xfc, 0xff, 0xfe]))
)

const upload = async (bytes, mediaType) => ({
	url: 'https://mmg.whatsapp.net/m/abc',
	fileSha256: sha256(bytes),
	fileEncSha256: computeMediaEncSha256(KEY, mediaType, bytes),
	mediaKey: KEY,
	directPath: '/m/abc',
	mediaKeyTimestamp: 1700000000
})

const throwingAck = () => {
	const ack = {}
	Object.defineProperty(ack, 'acknowledged', {
		get() {
			throw new Error('field boom')
		}
	})
	return ack
}

for (const [label, ack] of [
	['acknowledged-false', { acknowledged: false }],
	['error-string', { error: 'not sent' }],
	['error-object', { error: { code: 'x' } }],
	['throwing-acknowledged-getter', throwingAck()]
]) {
	test(`fix2137: a sender ack of ${label} refuses sound-sticker-send-failed`, async () => {
		await assert.rejects(sendSoundSticker({ send: async () => ack }, CHAT, WEBP, oggStream, upload), (err) => {
			assert.equal(err.code, 'service/sound-sticker-send-failed')
			assert.ok(err.context?.builtSoundSticker, 'the built sound sticker rides the verdict')
			return true
		})
	})
}

test('fix2137 control: void, plain and empty-error acks resolve as before', async () => {
	for (const ack of [undefined, {}, { id: 'M1' }, { acknowledged: true }, { error: null }, { error: '' }, { error: [] }]) {
		const built = await sendSoundSticker({ send: async () => ack }, CHAT, WEBP, oggStream, upload)
		assert.ok(built.protoBytes.length > 0)
	}
})
