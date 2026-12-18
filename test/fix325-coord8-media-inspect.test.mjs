// fix325-coord8-media-inspect.test.mjs — batch 3.0.25
// COORD8 items 344–345:
// - 344 (HB-1073 addendum 6): a malformed MP4 box or
//   the box budget inside moov discarded metadata
//   earlier boxes proved. The walk now stops and keeps
//   what it proved, like the trak loop always did.
// - 345 (HB-1073 addendum 7): the ID3v2 size was
//   decoded without the synchsafe mask, so a set MSB
//   shifted the MP3 frame walk past EOF or into the
//   first frame. Each size byte is masked to 7 bits.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { computeAudioDurationSeconds, computeVideoMetadata } from '../dist/esm/services/media-inspect.js'

const u32be = (n) => new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff])

const box = (type, payload) => {
	const out = new Uint8Array(8 + payload.length)
	out.set(u32be(out.length), 0)
	out.set(new TextEncoder().encode(type), 4)
	out.set(payload, 8)
	return out
}

const concat = (...parts) => {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
	let at = 0
	for (const p of parts) {
		out.set(p, at)
		at += p.length
	}

	return out
}

const mvhdV0 = (timescale, duration) => {
	const payload = new Uint8Array(20)
	payload.set(u32be(timescale), 12)
	payload.set(u32be(duration), 16)
	return box('mvhd', payload)
}

const tkhd = (width, height) => {
	// HB-1073 addendum 10: the standard tkhd layout —
	// width/height sit at payload offsets 76/80 (v0).
	const payload = new Uint8Array(84)
	payload[3] = 1 // track_enabled (HB-1073 add. 17)
	payload.set(u32be(width * 65536), 76)
	payload.set(u32be(height * 65536), 80)
	return box('tkhd', payload)
}

const hdlr = (handler) => {
	const payload = new Uint8Array(24)
	payload.set(new TextEncoder().encode(handler), 8)
	return box('hdlr', payload)
}

const trak = (width, height) => box('trak', concat(tkhd(width, height), box('mdia', hdlr('vide'))))

const mp4 = (moovPayload) => concat(box('ftyp', new TextEncoder().encode('isom0000isom')), box('moov', moovPayload))

// A box header whose declared size (4) is smaller than
// a header — the truncated free box a streaming write
// leaves behind.
const badBox = () => concat(u32be(4), new TextEncoder().encode('free'))

test('item 344: a malformed box after mvhd/trak keeps the proven metadata', () => {
	const video = mp4(concat(mvhdV0(1000, 5000), trak(640, 480), badBox()))
	const metadata = computeVideoMetadata(video)
	assert.equal(metadata?.seconds, 5)
	assert.equal(metadata?.width, 640)
	assert.equal(metadata?.height, 480)
})

test('item 344: the box budget inside moov keeps the proven metadata', () => {
	const filler = []
	for (let i = 0; i < 5000; i++) {
		filler.push(box('free', new Uint8Array(0)))
	}

	const video = mp4(concat(mvhdV0(1000, 5000), trak(640, 480), ...filler))
	const metadata = computeVideoMetadata(video)
	assert.equal(metadata?.seconds, 5)
	assert.equal(metadata?.width, 640)
	assert.equal(metadata?.height, 480)
})

test('item 344 control: a malformed box before any proof still computes nothing', () => {
	const video = mp4(concat(badBox(), mvhdV0(1000, 5000), trak(640, 480)))
	assert.equal(computeVideoMetadata(video), undefined)
})

test('item 344 control: a well-formed moov still computes whole', () => {
	const video = mp4(concat(mvhdV0(1000, 5000), trak(640, 480), box('free', new Uint8Array(4))))
	const metadata = computeVideoMetadata(video)
	assert.equal(metadata?.seconds, 5)
	assert.equal(metadata?.width, 640)
})

// MPEG1 Layer III, 128 kbps, 44100 Hz: frame length
// floor(144 * 128000 / 44100) = 417, 1152 samples.
const mp3Frame = () => {
	const frame = new Uint8Array(417)
	frame[0] = 0xff
	frame[1] = 0xfb
	frame[2] = 0x90
	frame[3] = 0x00
	return frame
}

const mp3Frames = (frames) => {
	const parts = []
	for (let i = 0; i < frames; i++) {
		parts.push(mp3Frame())
	}

	return concat(...parts)
}

const id3 = (sizeBytes) => {
	const tag = new Uint8Array(20)
	tag.set([0x49, 0x44, 0x33, 3, 0, 0, ...sizeBytes], 0)
	return tag
}

test('item 345: an MSB in the third ID3 size byte no longer erases the duration', () => {
	const bare = computeAudioDurationSeconds(mp3Frames(12))
	// Synchsafe size 10 written with the third byte's
	// MSB set: unmasked the walk lands past EOF.
	const tagged = computeAudioDurationSeconds(concat(id3([0, 0, 0x80, 10]), mp3Frames(12)))
	assert.equal(tagged, bare)
})

test('item 345: an MSB in the last ID3 size byte no longer understates the duration', () => {
	const bare = computeAudioDurationSeconds(mp3Frames(12))
	// Unmasked, size 138 lands inside the first frame
	// and the walk stamps 11 of 12 frames.
	const tagged = computeAudioDurationSeconds(concat(id3([0, 0, 0, 0x8a]), mp3Frames(12)))
	assert.equal(tagged, bare)
})

test('item 345 control: a clean synchsafe tag still skips whole', () => {
	const bare = computeAudioDurationSeconds(mp3Frames(12))
	const tagged = computeAudioDurationSeconds(concat(id3([0, 0, 0, 10]), mp3Frames(12)))
	assert.equal(tagged, bare)
})
