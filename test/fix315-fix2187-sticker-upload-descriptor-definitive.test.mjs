// fix2187 (HB-957 addendum 14): the sticker and
// sound-sticker upload validators judged a descriptor's
// locator/hash/key shape but not a definitive refusal
// field on the descriptor or its bytes, so a proto minted
// over a blob the port said was never stored. Both now
// refuse service/invalid-request. Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { buildSoundSticker } from '../dist/esm/services/sound-sticker.js'
import { buildSticker } from '../dist/esm/services/sticker.js'

const WEBP = new Uint8Array(
	Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex')
)
const KEY = new Uint8Array(32).fill(7)
const sha256 = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
const hasCode = (code) => (err) => err && err.code === code

// A minimal Ogg/Opus stream the sound-sticker builder
// accepts (head, tags, one 20 ms packet past pre-skip).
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
const oggStream = concat(
	oggPage(2, 0, 0, opusHead()),
	oggPage(0, 0, 1, opusTags()),
	oggPage(4, 312 + 960, 2, new Uint8Array([0xfc, 0xff, 0xfe]))
)

const descriptor = (bytes, mediaType, extra = {}) => ({
	url: 'https://mmg.whatsapp.net/m/sticker-x',
	fileSha256: sha256(bytes),
	fileEncSha256: computeMediaEncSha256(KEY, mediaType, bytes),
	mediaKey: KEY,
	directPath: '/m/sticker-x',
	mediaKeyTimestamp: 1700000000,
	...extra
})
const withRefusal = (bytes) => {
	const refused = new Uint8Array(bytes)
	refused.error = 'upload failed'
	return refused
}

for (const [label, extra] of [
	['error', { error: 'upload failed' }],
	['acknowledged-false', { acknowledged: false }],
	['errors-envelope', { errors: [{ message: 'upload failed' }] }]
]) {
	test(`fix2187: a sticker descriptor with ${label} refuses invalid-request`, async () => {
		await assert.rejects(
			() => buildSticker(async (bytes, mediaType) => descriptor(bytes, mediaType, extra), WEBP),
			hasCode('service/invalid-request')
		)
	})

	test(`fix2187: sound-sticker descriptors with ${label} refuse invalid-request`, async () => {
		await assert.rejects(
			() => buildSoundSticker(async (bytes, mediaType) => descriptor(bytes, mediaType, extra), WEBP, oggStream),
			hasCode('service/invalid-request')
		)
	})
}

test('fix2187: refusal fields on the descriptor byte fields refuse too', async () => {
	await assert.rejects(
		() =>
			buildSticker(async (bytes, mediaType) => {
				const built = descriptor(bytes, mediaType)
				built.mediaKey = withRefusal(KEY)
				return built
			}, WEBP),
		hasCode('service/invalid-request')
	)
	await assert.rejects(
		() =>
			buildSoundSticker(async (bytes, mediaType) => {
				const built = descriptor(bytes, mediaType)
				built.fileSha256 = withRefusal(built.fileSha256)
				return built
			}, WEBP, oggStream),
		hasCode('service/invalid-request')
	)
})

test('fix2187 contrast: an error-only descriptor keeps the invalid-request verdict', async () => {
	await assert.rejects(() => buildSticker(async () => ({ error: 'upload failed' }), WEBP), hasCode('service/invalid-request'))
})

test('fix2187 control: clean and empty-refusal descriptors still build both stickers', async () => {
	for (const extra of [{}, { error: '', errors: [], acknowledged: true }]) {
		const sticker = await buildSticker(async (bytes, mediaType) => descriptor(bytes, mediaType, extra), WEBP)
		assert.ok(sticker.protoBytes.length > 0)
		assert.equal(sticker.sticker.directPath, '/m/sticker-x')
		const sound = await buildSoundSticker(async (bytes, mediaType) => descriptor(bytes, mediaType, extra), WEBP, oggStream)
		assert.ok(sound.protoBytes.length > 0)
	}
})
