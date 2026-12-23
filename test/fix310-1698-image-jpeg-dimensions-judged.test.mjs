// fix310-1698-image-jpeg-dimensions-judged.test.mjs —
// HB-1073 addendum 27 (batch 3.1.0 G3 item 30): the
// image builder judged only the WebP canvas, so a JPEG
// claim the held bytes refuted stamped verbatim and an
// absent claim stamped nothing. The proven JPEG frame
// is now judged exactly like the canvas. Fully
// offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { jpegFrameDimensions } from '../dist/esm/services/media-inspect.js'
import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

const KEY = new Uint8Array(32).fill(7)
const sha256 = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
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
const jpegOf = (width, height) => {
	const app0 = new Uint8Array([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00])
	const sof = new Uint8Array(19)
	sof[0] = 0xff
	sof[1] = 0xc0
	sof[2] = 0x00
	sof[3] = 0x11
	sof[4] = 0x08
	sof[5] = (height >> 8) & 0xff
	sof[6] = height & 0xff
	sof[7] = (width >> 8) & 0xff
	sof[8] = width & 0xff
	sof[9] = 0x03
	sof.set([0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01], 10)
	return concat(new Uint8Array([0xff, 0xd8]), app0, sof, new Uint8Array([0xff, 0xd9]))
}
const jpeg = jpegOf(640, 480)
const imageWithBytes = (extra = {}) => ({
	image: {
		url: 'https://mmg.whatsapp.net/m/abc',
		mimetype: 'image/jpeg',
		mediaKey: KEY,
		directPath: '/m/abc',
		fileSha256: sha256(jpeg),
		fileEncSha256: computeMediaEncSha256(KEY, 'image', jpeg),
		fileLength: jpeg.length,
		mediaBytes: jpeg,
		...extra
	}
})

test('fix1698: the shared SOF walk proves the frame dimensions', () => {
	assert.deepEqual(jpegFrameDimensions(jpeg), { width: 640, height: 480 })
	assert.equal(jpegFrameDimensions(new Uint8Array([0x89, 0x50, 0x4e, 0x47])), undefined, 'non-JPEG bytes prove nothing')
	assert.equal(jpegFrameDimensions(new Uint8Array([0xff, 0xd8, 0xff, 0xd9])), undefined, 'a frame-less JPEG proves nothing')
})

test('fix1698: a refuted JPEG dimension claim refuses structured', () => {
	assert.throws(
		() => buildMessageProto(imageWithBytes({ width: 1, height: 1 })),
		(err) => err && err.code === 'content/invalid-number',
		'the 1x1 claim the bytes refute is refused'
	)
})

test('fix1698: absent dimensions stamp the proven JPEG frame', () => {
	const parsed = parseMessageProto(buildMessageProto(imageWithBytes()))
	assert.equal(parsed.content.image.width, 640)
	assert.equal(parsed.content.image.height, 480)
	const agreeing = parseMessageProto(buildMessageProto(imageWithBytes({ width: 640, height: 480 })))
	assert.equal(agreeing.content.image.width, 640, 'control: the true claim stands')
})
