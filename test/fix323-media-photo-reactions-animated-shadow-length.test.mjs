// fix323-media-photo-reactions-animated-shadow-length.test.mjs —
// batch 3.0.23 item 50 (HB-1004 addendum 213): isAnimatedWebp
// walked chunks with the view's shadowable length, so a shadow
// length flipped the verdict and an inflated one unbound the
// walk. It now delegates to the intrinsic container analysis.
// Trials fail without the fix; controls pin plain views.

import assert from 'node:assert/strict'
import test from 'node:test'

import { isAnimatedWebp } from '../dist/esm/services/photo-reactions.js'
import { webpIsAnimated } from '../dist/esm/services/sticker-exif.js'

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
const animated = () => {
	const header = new Uint8Array(16)
	header[6] = 99
	header[9] = 49
	header[12] = 100
	const frame = chunk('ANMF', new Uint8Array([...header, ...vp8l()]))
	return riff([vp8x(0x02), chunk('ANIM', new Uint8Array(6)), frame])
}
const still = () => riff([vp8x(0), vp8l()])

const shadowLength = (bytes, length) => {
	const view = new Uint8Array(bytes)
	Object.defineProperty(view, 'length', { value: length })
	return view
}

test('item 50: a shadow length cannot flip the animation verdict', () => {
	assert.equal(isAnimatedWebp(animated()), true)
	assert.equal(isAnimatedWebp(shadowLength(animated(), 5)), true, 'the intrinsic length governs, not the shadow')
	assert.equal(isAnimatedWebp(shadowLength(animated(), 5)), webpIsAnimated(shadowLength(animated(), 5)))
	assert.equal(isAnimatedWebp(still()), false)
	assert.equal(isAnimatedWebp(shadowLength(still(), 50_000_000)), false, 'an inflated shadow does not unbound the walk')
})
