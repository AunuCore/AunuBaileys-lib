// fix323-media-webp-alpha-coherence.test.mjs — batch 3.0.23
// item 47 (HB-1037 addendum 6): the VP8X alpha flag (0x10) and
// top-level ALPH chunks were never judged, so a lossy image
// claiming alpha without alpha data (and the mirror shapes)
// certified as a coherent container. Trials fail without the
// fix; controls pin coherent alpha in both image kinds.

import assert from 'node:assert/strict'
import test from 'node:test'

import { webpCanvasSize, writeStickerExifToWebP } from '../dist/esm/services/sticker-exif.js'

const chunk = (cc, data) => {
	const out = new Uint8Array(8 + data.length + (data.length % 2))
	for (let i = 0; i < 4; i++) {
		out[i] = cc.charCodeAt(i)
	}
	new DataView(out.buffer).setUint32(4, data.length, true)
	out.set(data, 8)
	return out
}
const riff = (chunks) => {
	const body = chunks.reduce((n, c) => n + c.length, 0)
	const out = new Uint8Array(12 + body)
	out.set([0x52, 0x49, 0x46, 0x46])
	new DataView(out.buffer).setUint32(4, 4 + body, true)
	out.set([0x57, 0x45, 0x42, 0x50], 8)
	let at = 12
	for (const c of chunks) {
		out.set(c, at)
		at += c.length
	}
	return out
}
const vp8x = (flags) => {
	const data = new Uint8Array(10)
	data[0] = flags
	data[4] = 99
	data[7] = 49
	return chunk('VP8X', data)
}
const vp8 = () => {
	const data = new Uint8Array(10)
	// Batch 3.0.25 amendment (items 111/210): the frame tag
	// carries show_frame and a frame size covering the
	// 10-byte payload (3 + 7).
	data[0] = 0x10 | (7 << 5)
	data[3] = 0x9d
	data[4] = 0x01
	data[5] = 0x2a
	new DataView(data.buffer).setUint16(6, 100, true)
	new DataView(data.buffer).setUint16(8, 50, true)
	return chunk('VP8 ', data)
}
const vp8l = (alphaUsed) => {
	const data = new Uint8Array(6) /* batch 3.0.25 item 210: VP8L data byte past the header */
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, 99 | (49 << 14) | (alphaUsed ? 1 << 28 : 0), true)
	return chunk('VP8L', data)
}
// HB-1037 addendum 13: the ALPH header is judged — a
// VP8L-compressed plane (compression 1) is coherent by
// header; a raw plane would need width*height bytes.
const alph = () => chunk('ALPH', new Uint8Array([0x01, 1, 2, 3]))

test('item 47: lossy alpha claims are judged against ALPH presence, position, and count', () => {
	// Flag set, no ALPH: a lossy image carries no alpha of its own.
	assert.equal(webpCanvasSize(riff([vp8x(0x10), vp8()])), undefined)
	// ALPH present, flag clear.
	assert.equal(webpCanvasSize(riff([vp8x(0), alph(), vp8()])), undefined)
	// ALPH after the image it describes.
	assert.equal(webpCanvasSize(riff([vp8x(0x10), vp8(), alph()])), undefined)
	// Doubled ALPH.
	assert.equal(webpCanvasSize(riff([vp8x(0x10), alph(), alph(), vp8()])), undefined)
	// Controls: flag + one ALPH ahead of the image; no alpha at all.
	assert.deepEqual(webpCanvasSize(riff([vp8x(0x10), alph(), vp8()])), { width: 100, height: 50 })
	assert.deepEqual(webpCanvasSize(riff([vp8x(0), vp8()])), { width: 100, height: 50 })
})

test('item 47: lossless alpha answers to the bitstream bit, never to an ALPH chunk', () => {
	// ALPH beside a lossless image is incoherent either way.
	assert.equal(webpCanvasSize(riff([vp8x(0x10), alph(), vp8l(true)])), undefined)
	assert.equal(webpCanvasSize(riff([vp8x(0), alph(), vp8l(false)])), undefined)
	// Flag contradicts the header alpha_used bit.
	assert.equal(webpCanvasSize(riff([vp8x(0x10), vp8l(false)])), undefined)
	assert.equal(webpCanvasSize(riff([vp8x(0), vp8l(true)])), undefined)
	// Controls: flag and bit agree.
	assert.deepEqual(webpCanvasSize(riff([vp8x(0x10), vp8l(true)])), { width: 100, height: 50 })
	assert.deepEqual(webpCanvasSize(riff([vp8x(0), vp8l(false)])), { width: 100, height: 50 })
})

test('item 47: a simple-format file carrying ALPH is refused, and the EXIF writer keeps lossless alpha coherent', () => {
	assert.equal(webpCanvasSize(riff([alph(), vp8()])), undefined)
	assert.deepEqual(webpCanvasSize(riff([vp8()])), { width: 100, height: 50 })
	// Stamping EXIF onto a simple lossless-alpha file synthesises
	// a VP8X whose alpha flag matches the bitstream.
	const stamped = writeStickerExifToWebP(riff([vp8l(true)]), { packId: 'p1' })
	assert.deepEqual(webpCanvasSize(stamped), { width: 100, height: 50 })
})
