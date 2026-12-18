// fix328-fix1207 — HB-1073 addendum 19: the trak walk
// breaking before mdia was ever read (shared budget
// spent by free boxes, or a malformed box between tkhd
// and mdia) left the handler at its initial 'absent', so
// a soun track contributed video dimensions through the
// fallback — the addendum 13 failure through the trak
// loop's break. The fallback now requires a completed
// trak walk; an interrupted judgement closes it.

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
const badBox = () => {
	const out = new Uint8Array(8)
	out.set(u32be(4), 0)
	out.set(new TextEncoder().encode('free'), 4)
	return out
}
const freeBox = () => box('free', new Uint8Array(0))

test('HB-1073 add. 19: a soun track behind a malformed trak box contributes no video dimensions', () => {
	const meta = computeVideoMetadata(mp4([tkhd(640, 480), badBox(), box('mdia', hdlr('soun'))]))
	assert.equal(meta?.width, undefined)
	assert.equal(meta?.height, undefined)
})

test('HB-1073 add. 19: a soun track behind a budget-spending free run contributes no video dimensions', () => {
	const meta = computeVideoMetadata(mp4([tkhd(640, 480), ...Array.from({ length: 4100 }, freeBox), box('mdia', hdlr('soun'))]))
	assert.equal(meta?.width, undefined)
	assert.equal(meta?.height, undefined)
})

test('HB-1073 add. 19 controls: direct soun and vide handlers keep their verdicts', () => {
	assert.equal(computeVideoMetadata(mp4([tkhd(640, 480), box('mdia', hdlr('soun'))])), undefined)
	const vide = computeVideoMetadata(mp4([tkhd(640, 480), box('mdia', hdlr('vide'))]))
	assert.equal(vide?.width, 640)
	assert.equal(vide?.height, 480)
})

test('HB-1073 add. 19 control: a handler-less completed trak still takes the fallback', () => {
	const meta = computeVideoMetadata(mp4([tkhd(640, 480)]))
	assert.equal(meta?.width, 640, 'a trak walk that completes without mdia/hdlr keeps the addendum 13 fallback')
	assert.equal(meta?.height, 480)
})

test('HB-1073 add. 19 control: a vide judgement proven before a later break stands', () => {
	const meta = computeVideoMetadata(mp4([tkhd(640, 480), box('mdia', hdlr('vide')), badBox()]))
	assert.equal(meta?.width, 640, 'the break does not erase what the walk already proved (addendum 6)')
	assert.equal(meta?.height, 480)
})
