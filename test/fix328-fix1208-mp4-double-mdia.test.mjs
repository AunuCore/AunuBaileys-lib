// fix328-fix1208 — HB-1073 addendum 20: two mdia boxes
// in one trak let the last handler overwrite the first
// (vide then soun discarded proven video dimensions;
// soun then vide stamped them), while mvhd/tkhd in the
// same walk hold the first complete value (addendum 5).
// A trak carries one mdia; a second one leaves the
// handler judgement undecided, closing both the video
// dimensions and the fallback either order.

import assert from 'node:assert/strict'
import test from 'node:test'

import { computeVideoMetadata } from '../dist/esm/services/media-inspect.js'

const concat = (...parts) => {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
	let at = 0
	for (const p of parts) {
		out.set(p, at)
		at += p.length
	}

	return out
}
const u32be = (n) => new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff])
const box = (type, payload) => {
	const out = new Uint8Array(8 + payload.length)
	out.set(u32be(out.length), 0)
	out.set(new TextEncoder().encode(type), 4)
	out.set(payload, 8)
	return out
}
const mvhdV0 = (timescale, duration) => {
	const payload = new Uint8Array(20)
	payload.set(u32be(timescale), 12)
	payload.set(u32be(duration), 16)
	return box('mvhd', payload)
}
const tkhd = (width, height) => {
	const payload = new Uint8Array(84)
	payload[3] = 1 // track_enabled (HB-1073 addendum 17)
	payload.set(u32be(width * 65536), 76)
	payload.set(u32be(height * 65536), 80)
	return box('tkhd', payload)
}
const hdlr = (handler) => {
	const payload = new Uint8Array(24)
	payload.set(new TextEncoder().encode(handler), 8)
	return box('hdlr', payload)
}
const mp4 = (trakChildren) =>
	concat(
		box('ftyp', new TextEncoder().encode('isom0000isom')),
		box('moov', concat(mvhdV0(1000, 5000), box('trak', concat(...trakChildren))))
	)

test('HB-1073 add. 20: mdia soun then mdia vide stamps no video dimensions', () => {
	const meta = computeVideoMetadata(mp4([tkhd(640, 480), box('mdia', hdlr('soun')), box('mdia', hdlr('vide'))]))
	assert.equal(meta?.width, undefined, 'the last mdia does not win the handler judgement')
	assert.equal(meta?.height, undefined)
})

test('HB-1073 add. 20: mdia vide then mdia soun stamps no video dimensions either', () => {
	const meta = computeVideoMetadata(mp4([tkhd(640, 480), box('mdia', hdlr('vide')), box('mdia', hdlr('soun'))]))
	assert.equal(meta?.width, undefined, 'the double-mdia judgement is order-independent')
	assert.equal(meta?.height, undefined)
})

test('HB-1073 add. 20 controls: single-mdia tracks keep their verdicts', () => {
	const vide = computeVideoMetadata(mp4([tkhd(640, 480), box('mdia', hdlr('vide'))]))
	assert.equal(vide?.width, 640)
	assert.equal(vide?.height, 480)
	assert.equal(computeVideoMetadata(mp4([tkhd(640, 480), box('mdia', hdlr('soun'))])), undefined)
})
