// fix328-fix1176 — batch 3.0.28 item 10 (HB-1073 addendum 16):
// the MP4 handler judgement answered 'absent' when its
// box budget ran out or a malformed box stopped the mdia
// walk before any hdlr — and 'absent' is the state that
// opens the dimension fallback, so a soun track whose
// handler hid behind the budget contributed video
// dimensions. An undecided judgement now answers
// 'unknown' and keeps the fallback shut. Trials fail
// without the fix; controls pin soun-first and vide.

import assert from 'node:assert/strict'
import test from 'node:test'

import { computeVideoMetadata } from '../dist/esm/services/media-inspect.js'

const cat = (...parts) => {
	const total = parts.reduce((sum, part) => sum + part.length, 0)
	const out = new Uint8Array(total)
	let offset = 0
	for (const part of parts) {
		out.set(part, offset)
		offset += part.length
	}

	return out
}

const u32 = (value) => new Uint8Array([(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255])
const box = (type, payload) => cat(u32(8 + payload.length), new TextEncoder().encode(type), payload)
const mvhd = () => {
	const payload = new Uint8Array(100)
	payload.set(u32(1000), 12)
	payload.set(u32(5000), 16)
	return box('mvhd', payload)
}
const tkhd = (width, height, flags = 1) => {
	const payload = new Uint8Array(92)
	payload[3] = flags & 255
	payload.set(u32(width << 16), 76)
	payload.set(u32(height << 16), 80)
	return box('tkhd', payload)
}
const hdlr = (handler) => {
	const payload = new Uint8Array(24)
	payload.set(new TextEncoder().encode(handler), 8)
	return box('hdlr', payload)
}
const trak = (width, height, handler, mdiaExtra = []) => box('trak', cat(tkhd(width, height), box('mdia', cat(...mdiaExtra, hdlr(handler)))))
const mp4 = (...traks) => cat(box('ftyp', new TextEncoder().encode('isom0000')), box('moov', cat(mvhd(), ...traks)))

test('fix1176: a soun handler behind the box budget contributes no video dimensions', () => {
	const manyFree = Array.from({ length: 4100 }, () => box('free', new Uint8Array(0)))
	const metadata = computeVideoMetadata(mp4(trak(640, 480, 'soun', manyFree)))
	assert.equal(metadata?.width, undefined)
	assert.equal(metadata?.height, undefined)
})

test('fix1176: a soun handler behind a malformed box contributes no video dimensions', () => {
	const badBox = cat(u32(4), new TextEncoder().encode('free'))
	const metadata = computeVideoMetadata(mp4(trak(640, 480, 'soun', [badBox])))
	assert.equal(metadata?.width, undefined)
	assert.equal(metadata?.height, undefined)
})

test('fix1176 controls: judged handlers keep their verdicts', () => {
	assert.equal(computeVideoMetadata(mp4(trak(640, 480, 'soun')))?.width, undefined)
	const video = computeVideoMetadata(mp4(trak(640, 480, 'vide')))
	assert.equal(video?.width, 640)
	assert.equal(video?.height, 480)
})
