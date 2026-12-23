// fix1930 (HB-1073 addendum 28): the JPEG walk read only
// the SOF segment, so a portrait camera JPEG (coded
// 640x480, EXIF Orientation 6, display 480x640) stamped
// the coded dimensions and refused the true display claim.
// Orientation 5-8 now transposes. Fully offline.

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
const sofOf = (width, height) => {
	const sof = new Uint8Array(19)
	sof.set([0xff, 0xc0, 0x00, 0x11, 0x08, (height >> 8) & 0xff, height & 0xff, (width >> 8) & 0xff, width & 0xff, 0x03])
	sof.set([0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01], 10)
	return sof
}
const exifApp1 = (orientation, bigEndian = false) => {
	// APP1: "Exif\0\0" + TIFF header + IFD0 with one
	// Orientation entry (tag 0x0112, SHORT, count 1).
	const body = new Uint8Array(6 + 8 + 2 + 12 + 4)
	body.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 0)
	const u16 = (at, value) => {
		if (bigEndian) body.set([(value >> 8) & 0xff, value & 0xff], at)
		else body.set([value & 0xff, (value >> 8) & 0xff], at)
	}
	const u32 = (at, value) => {
		if (bigEndian) body.set([(value >>> 24) & 0xff, (value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff], at)
		else body.set([value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, (value >>> 24) & 0xff], at)
	}
	body.set(bigEndian ? [0x4d, 0x4d] : [0x49, 0x49], 6)
	u16(8, 42)
	u32(10, 8)
	u16(14, 1)
	u16(16, 0x0112)
	u16(18, 3)
	u32(20, 1)
	u16(24, orientation)
	const segment = new Uint8Array(4 + body.length)
	segment.set([0xff, 0xe1, ((body.length + 2) >> 8) & 0xff, (body.length + 2) & 0xff], 0)
	segment.set(body, 4)
	return segment
}
const jpegWith = (orientation, bigEndian) =>
	concat(new Uint8Array([0xff, 0xd8]), exifApp1(orientation, bigEndian), sofOf(640, 480), new Uint8Array([0xff, 0xd9]))

test('fix1930: orientation 6 transposes the coded frame to display dimensions', () => {
	assert.deepEqual(jpegFrameDimensions(jpegWith(6)), { width: 480, height: 640 })
	assert.deepEqual(jpegFrameDimensions(jpegWith(8, true)), { width: 480, height: 640 }, 'big-endian TIFF reads too')
	assert.deepEqual(jpegFrameDimensions(jpegWith(5)), { width: 480, height: 640 })
})

test('fix1930 control: orientation 1-4 and absent EXIF keep coded dimensions', () => {
	assert.deepEqual(jpegFrameDimensions(jpegWith(3)), { width: 640, height: 480 })
	assert.deepEqual(jpegFrameDimensions(jpegWith(1)), { width: 640, height: 480 })
	const plain = concat(new Uint8Array([0xff, 0xd8]), sofOf(640, 480), new Uint8Array([0xff, 0xd9]))
	assert.deepEqual(jpegFrameDimensions(plain), { width: 640, height: 480 })
	const malformed = jpegWith(6)
	malformed[12] = 0x00
	assert.deepEqual(jpegFrameDimensions(malformed), { width: 640, height: 480 }, 'unreadable EXIF leaves coded dimensions')
})

test('fix1930: the builder stamps display dimensions and accepts the display claim', () => {
	const jpeg = jpegWith(6)
	const image = (extra = {}) => ({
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
	const parsed = parseMessageProto(buildMessageProto(image()))
	assert.equal(parsed.content.image.width, 480)
	assert.equal(parsed.content.image.height, 640)
	const claimed = parseMessageProto(buildMessageProto(image({ width: 480, height: 640 })))
	assert.equal(claimed.content.image.width, 480, 'the true display claim stands')
	assert.throws(() => buildMessageProto(image({ width: 640, height: 480 })), (err) => err.code === 'content/invalid-number')
})
