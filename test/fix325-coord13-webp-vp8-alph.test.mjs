// fix325-coord13-webp-vp8-alph.test.mjs — COORD13 (batch 3.0.25)
//
// Item 378 (HB-1037 addendum 12): a VP8 lossy frameSize
//   under 7 certified a canvas read from bytes outside
//   the claimed frame (the dimensions sit at bytes 6-9,
//   past tag + start code). frameSize < 7 now refuses.
// Item 379 (HB-1037 addendum 13): ALPH content was judged
//   only for non-emptiness — a reserved-bits header, a
//   reserved compression value, and a raw alpha plane
//   shorter than the canvas all certified alpha. The
//   header byte is now judged, and a raw plane must
//   carry exactly width*height bytes.
//
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { webpCanvasSize } from '../dist/esm/services/sticker-exif.js'

const u32le = (n) => new Uint8Array([n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >> 24) & 0xff])
const u24le = (n) => new Uint8Array([n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff])

const chunk = (fourcc, payload) => {
	const head = new Uint8Array(8)
	head.set(new TextEncoder().encode(fourcc), 0)
	head.set(u32le(payload.length), 4)
	const pad = payload.length % 2 === 1 ? new Uint8Array([0]) : new Uint8Array(0)
	const out = new Uint8Array(head.length + payload.length + pad.length)
	out.set(head, 0)
	out.set(payload, head.length)
	out.set(pad, head.length + payload.length)
	return out
}

const riff = (...chunks) => {
	const body = chunks.reduce((sum, c) => sum + c.length, 0)
	const out = new Uint8Array(12 + body)
	out.set(new TextEncoder().encode('RIFF'), 0)
	out.set(u32le(4 + body), 4)
	out.set(new TextEncoder().encode('WEBP'), 8)
	let offset = 12
	for (const c of chunks) {
		out.set(c, offset)
		offset += c.length
	}

	return out
}

const vp8Payload = ({ frameSize, width = 100, height = 100 } = {}) => {
	const payload = new Uint8Array(10)
	const size = frameSize ?? payload.length - 3
	payload[0] = (1 << 4) | ((size & 0x07) << 5)
	payload[1] = (size >> 3) & 0xff
	payload[2] = (size >> 11) & 0xff
	payload[3] = 0x9d
	payload[4] = 0x01
	payload[5] = 0x2a
	payload[6] = width & 0xff
	payload[7] = (width >> 8) & 0x3f
	payload[8] = height & 0xff
	payload[9] = (height >> 8) & 0x3f
	return payload
}

const vp8x = (width, height, flags) => {
	const payload = new Uint8Array(10)
	payload[0] = flags
	payload.set(u24le(width - 1), 4)
	payload.set(u24le(height - 1), 7)
	return chunk('VP8X', payload)
}

const alphChunk = (header, planeBytes) => {
	const payload = new Uint8Array(1 + planeBytes)
	payload[0] = header
	payload.fill(0x80, 1)
	return chunk('ALPH', payload)
}

const anim = () => chunk('ANIM', new Uint8Array(6))

const anmf = (width, height, subchunks) => {
	const head = new Uint8Array(16)
	head.set(u24le(width - 1), 6)
	head.set(u24le(height - 1), 9)
	const body = subchunks.reduce((sum, c) => sum + c.length, 0)
	const payload = new Uint8Array(16 + body)
	payload.set(head, 0)
	let offset = 16
	for (const c of subchunks) {
		payload.set(c, offset)
		offset += c.length
	}

	return chunk('ANMF', payload)
}

// ---- item 378: VP8 frameSize undershoot ------------------------------------------------

for (const frameSize of [0, 1, 6]) {
	test(`item 378 (HB-1037 add. 12): VP8 frameSize ${frameSize} certifies no canvas`, () => {
		const webp = riff(chunk('VP8 ', vp8Payload({ frameSize })))
		assert.equal(webpCanvasSize(webp), undefined)
	})
}

test('item 378 control: VP8 frameSize 7 still judges', () => {
	const webp = riff(chunk('VP8 ', vp8Payload({ frameSize: 7 })))
	assert.deepEqual(webpCanvasSize(webp), { width: 100, height: 100 })
})

// ---- item 379: ALPH header and raw-plane judgement --------------------------------------

const stillWithAlph = (alph) =>
	riff(vp8x(4, 3, 0x10), alph, chunk('VP8 ', vp8Payload({ width: 4, height: 3 })))

test('item 379 (HB-1037 add. 13): an ALPH header with reserved bits set is refused', () => {
	assert.equal(webpCanvasSize(stillWithAlph(alphChunk(0xff, 0))), undefined)
})

test('item 379 (HB-1037 add. 13): an ALPH header with reserved compression is refused', () => {
	assert.equal(webpCanvasSize(stillWithAlph(alphChunk(0x02, 12))), undefined)
	assert.equal(webpCanvasSize(stillWithAlph(alphChunk(0x03, 12))), undefined)
})

test('item 379 (HB-1037 add. 13): a raw ALPH plane short of the canvas is refused', () => {
	assert.equal(webpCanvasSize(stillWithAlph(alphChunk(0x00, 0))), undefined, 'a header-only raw plane carries no alpha')
	assert.equal(webpCanvasSize(stillWithAlph(alphChunk(0x00, 11))), undefined, 'one byte short of 4x3')
	assert.equal(webpCanvasSize(stillWithAlph(alphChunk(0x00, 13))), undefined, 'one byte past 4x3')
})

test('item 379 control: a full raw ALPH plane judges', () => {
	assert.deepEqual(webpCanvasSize(stillWithAlph(alphChunk(0x00, 12))), { width: 4, height: 3 })
})

test('item 379 control: a VP8L-compressed ALPH plane judges by header alone', () => {
	assert.deepEqual(webpCanvasSize(stillWithAlph(alphChunk(0x01, 3))), { width: 4, height: 3 })
})

test('item 379 (HB-1037 add. 13): a raw ALPH plane short of its ANMF frame is refused', () => {
	const webp = riff(
		vp8x(4, 3, 0x12),
		anim(),
		anmf(4, 3, [alphChunk(0x00, 5), chunk('VP8 ', vp8Payload({ width: 4, height: 3 }))])
	)
	assert.equal(webpCanvasSize(webp), undefined)
})

test('item 379 control: a full raw ALPH plane inside an ANMF frame judges', () => {
	const webp = riff(
		vp8x(4, 3, 0x12),
		anim(),
		anmf(4, 3, [alphChunk(0x00, 12), chunk('VP8 ', vp8Payload({ width: 4, height: 3 }))])
	)
	assert.deepEqual(webpCanvasSize(webp), { width: 4, height: 3 })
})
