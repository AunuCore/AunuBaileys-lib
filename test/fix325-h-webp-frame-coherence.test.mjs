// fix325-h-webp-frame-coherence.test.mjs — batch
// 3.0.25 items 111, 177, 210 (HB-1037 addenda 2, 6,
// 11): VP8 frames that are not shown, carry an
// unassigned version, or claim a frame size past
// their chunk were judged as sticker frames; ANMF
// frames with reserved flag bits set, header-only
// VP8L bodies, zero-size ALPH, and ALPH beside a VP8L
// image all passed the walk. Trials fail without the
// fixes; controls pin coherent frames.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { webpCanvasSize } from '../dist/esm/services/sticker-exif.js'
import { inspectStickerWebp } from '../dist/esm/services/sticker.js'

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

// A minimal VP8 keyframe payload: 3-byte frame tag
// (frame_type 0, version bits 1-3, show_frame bit 4,
// frame size bits 5-23), start code 9d 01 2a, then
// the 14-bit dimensions at bytes 6-9.
const vp8Payload = ({ showFrame = 1, version = 0, frameSize, width = 512, height = 512 } = {}) => {
	const payload = new Uint8Array(10)
	const size = frameSize ?? payload.length - 3
	payload[0] = ((version & 0x07) << 1) | ((showFrame & 0x01) << 4) | ((size & 0x07) << 5)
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

const vp8lPayload = (width, height, extraBytes = 1) => {
	const bits = (width - 1) | ((height - 1) << 14)
	const payload = new Uint8Array(5 + extraBytes)
	payload[0] = 0x2f
	payload[1] = bits & 0xff
	payload[2] = (bits >> 8) & 0xff
	payload[3] = (bits >> 16) & 0xff
	payload[4] = (bits >> 24) & 0xff
	return payload
}

const vp8x = (width, height, flags = 0x02) => {
	const payload = new Uint8Array(10)
	payload[0] = flags
	payload.set(u24le(width - 1), 4)
	payload.set(u24le(height - 1), 7)
	return chunk('VP8X', payload)
}

const anim = () => chunk('ANIM', new Uint8Array(6))

const anmf = ({ flags = 0, subchunks = [] } = {}) => {
	const head = new Uint8Array(16)
	head.set(u24le(511), 6)
	head.set(u24le(511), 9)
	head[15] = flags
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

const alph = (size) => chunk('ALPH', new Uint8Array(size).fill(1))

const invalidWebp = (err) => err instanceof KernelError && err.code === 'service/invalid-request'

// ---- item 111: show_frame and ANMF reserved flags -------------------------------------------------

test('item 111: a VP8 frame with show_frame 0 is not a sticker frame', () => {
	const webp = riff(chunk('VP8 ', vp8Payload({ showFrame: 0 })))
	assert.equal(webpCanvasSize(webp), undefined)
	assert.throws(() => inspectStickerWebp(webp), invalidWebp)
})

test('item 111: an ANMF frame with reserved flag bits set is refused', () => {
	const webp = riff(vp8x(512, 512), anim(), anmf({ flags: 0x04, subchunks: [chunk('VP8 ', vp8Payload())] }))
	assert.throws(() => inspectStickerWebp(webp), invalidWebp)
})

// ---- item 177: VP8 version domain -------------------------------------------------------------------

test('item 177: a VP8 frame with version 4 is refused', () => {
	const webp = riff(chunk('VP8 ', vp8Payload({ version: 4 })))
	assert.equal(webpCanvasSize(webp), undefined)
	assert.throws(() => inspectStickerWebp(webp), invalidWebp)
})

test('item 177 control: VP8 version 3 still judges', () => {
	const webp = riff(chunk('VP8 ', vp8Payload({ version: 3 })))
	assert.deepEqual(webpCanvasSize(webp), { width: 512, height: 512 })
})

// ---- item 210: frame-size coherence and ALPH placement ----------------------------------------------

test('item 210: a VP8 frame size past its chunk is refused', () => {
	const webp = riff(chunk('VP8 ', vp8Payload({ frameSize: 4096 })))
	assert.equal(webpCanvasSize(webp), undefined)
	assert.throws(() => inspectStickerWebp(webp), invalidWebp)
})

test('item 210: a header-only VP8L body is refused', () => {
	const webp = riff(chunk('VP8L', vp8lPayload(512, 512, 0)))
	assert.equal(webpCanvasSize(webp), undefined)
	assert.throws(() => inspectStickerWebp(webp), invalidWebp)
})

test('item 210: ALPH beside a VP8L frame image is refused', () => {
	const webp = riff(vp8x(512, 512), anim(), anmf({ subchunks: [alph(4), chunk('VP8L', vp8lPayload(512, 512))] }))
	assert.throws(() => inspectStickerWebp(webp), invalidWebp)
})

test('item 210: a zero-size ALPH is refused', () => {
	const webp = riff(vp8x(512, 512), anim(), anmf({ subchunks: [alph(0), chunk('VP8 ', vp8Payload())] }))
	assert.throws(() => inspectStickerWebp(webp), invalidWebp)
})

test('item 210 control: ALPH beside a VP8 frame image still judges', () => {
	const webp = riff(vp8x(512, 512), anim(), anmf({ subchunks: [alph(4), chunk('VP8 ', vp8Payload())] }))
	const info = inspectStickerWebp(webp)
	assert.equal(info.width, 512)
	assert.equal(info.isAnimated, true)
})

test('item 210 control: a coherent VP8 frame still judges', () => {
	const webp = riff(chunk('VP8 ', vp8Payload()))
	assert.deepEqual(webpCanvasSize(webp), { width: 512, height: 512 })
	assert.equal(inspectStickerWebp(webp).width, 512)
})
