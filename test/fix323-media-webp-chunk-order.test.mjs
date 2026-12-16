// fix323-media-webp-chunk-order.test.mjs — batch 3.0.23 item 73
// (HB-1037 addendum 7): chunk position was never judged — a
// VP8X that was not the first chunk and an ANIM landing after
// the first frame certified as a coherent container. Trials
// fail without the fix; controls pin the lawful order.

import assert from 'node:assert/strict'
import test from 'node:test'

import { webpCanvasSize, webpIsAnimated } from '../dist/esm/services/sticker-exif.js'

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
const vp8l = () => {
	const data = new Uint8Array(6) /* batch 3.0.25 item 210: VP8L data byte past the header */
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, 99 | (49 << 14), true)
	return chunk('VP8L', data)
}
const anim = () => chunk('ANIM', new Uint8Array(6))
const anmf = () => {
	const header = new Uint8Array(16)
	header[6] = 99
	header[9] = 49
	header[12] = 100
	return chunk('ANMF', new Uint8Array([...header, ...vp8l()]))
}

test('item 73: VP8X is only the extended header as the first chunk', () => {
	assert.equal(webpCanvasSize(riff([vp8l(), vp8x(0)])), undefined)
	assert.deepEqual(webpCanvasSize(riff([vp8x(0), vp8l()])), { width: 100, height: 50 })
})

test('item 73: ANIM must precede the first frame', () => {
	assert.equal(webpIsAnimated(riff([vp8x(0x02), anmf(), anim()])), false)
	assert.equal(webpCanvasSize(riff([vp8x(0x02), anmf(), anim()])), undefined)
	assert.equal(webpIsAnimated(riff([vp8x(0x02), anim(), anmf()])), true)
	assert.deepEqual(webpCanvasSize(riff([vp8x(0x02), anim(), anmf()])), { width: 100, height: 50 })
})
