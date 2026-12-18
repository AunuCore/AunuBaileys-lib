// fix325-h-media-metadata.test.mjs — batch 3.0.25
// item 101 (HB-1073): the library had no media
// metadata computation — builders stamped caller
// claims for seconds/width/height. Pure-JS parsers
// now compute MP3/AMR/MP4/Ogg durations and MP4
// video dimensions from the bytes, bounded and
// copy-judged. Trials fail without the computation;
// controls pin malformed input computing nothing.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	computeAudioDurationSeconds,
	computeMediaMetadata,
	computeVideoMetadata
} from '../dist/esm/services/media-inspect.js'

// ---- MP4 builders ------------------------------------------------------------------------------------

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

const mvhdV1 = (timescale, duration) => {
	const payload = new Uint8Array(32)
	payload[0] = 1
	payload.set(u32be(timescale), 20)
	payload.set(u32be(Math.floor(duration / 2 ** 32)), 24)
	payload.set(u32be(duration >>> 0), 28)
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

const trak = (width, height, handler = 'vide') => box('trak', concat(tkhd(width, height), box('mdia', hdlr(handler))))

const mp4 = (moovPayload) => concat(box('ftyp', new TextEncoder().encode('isom0000isom')), box('moov', moovPayload))

// ---- MP3 builder ---------------------------------------------------------------------------------------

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

const mp3 = (frames, withId3 = false) => {
	const parts = []
	if (withId3) {
		const id3 = new Uint8Array(20)
		id3.set([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 10], 0)
		parts.push(id3)
	}

	for (let i = 0; i < frames; i++) {
		parts.push(mp3Frame())
	}

	return concat(...parts)
}

// ---- item 101 trials -----------------------------------------------------------------------------------

test('item 101: MP4 video metadata computes from mvhd and tkhd', () => {
	const video = mp4(concat(mvhdV0(1000, 90500), trak(1280, 720)))
	const metadata = computeVideoMetadata(video)
	assert.equal(metadata?.width, 1280)
	assert.equal(metadata?.height, 720)
	assert.equal(metadata?.durationSeconds, 90.5)
	assert.equal(metadata?.seconds, 91)
})

test('item 101: mvhd version 1 durations compute', () => {
	const video = mp4(concat(mvhdV1(600, 600 * 42), trak(640, 360)))
	assert.equal(computeVideoMetadata(video)?.durationSeconds, 42)
	assert.equal(computeAudioDurationSeconds(video), 42)
})

test('item 101: the video track wins over an audio track', () => {
	const video = mp4(concat(mvhdV0(1000, 5000), trak(320, 240, 'soun'), trak(1920, 1080, 'vide')))
	const metadata = computeVideoMetadata(video)
	assert.equal(metadata?.width, 1920)
	assert.equal(metadata?.height, 1080)
})

test('item 101: MP3 duration computes by frame walk', () => {
	const seconds = computeAudioDurationSeconds(mp3(100))
	assert.ok(Math.abs(seconds - (100 * 1152) / 44100) < 1e-9, `got ${seconds}`)
})

test('item 101: MP3 duration skips an ID3v2 tag', () => {
	const seconds = computeAudioDurationSeconds(mp3(50, true))
	assert.ok(Math.abs(seconds - (50 * 1152) / 44100) < 1e-9, `got ${seconds}`)
})

test('item 101: AMR-NB duration computes by frame sizes', () => {
	const frames = []
	for (let i = 0; i < 25; i++) {
		const frame = new Uint8Array(13) // FT0: 13 bytes
		frame[0] = 0x04
		frames.push(frame)
	}

	const amr = concat(new TextEncoder().encode('#!AMR\n'), ...frames)
	assert.equal(computeAudioDurationSeconds(amr), 0.5)
})

test('item 101: computeMediaMetadata stamps whole seconds', () => {
	const metadata = computeMediaMetadata(mp3(100))
	assert.equal(metadata.seconds, 3)
	assert.ok(metadata.durationSeconds > 2.6 && metadata.durationSeconds < 2.62)
})

test('item 101 control: malformed bytes compute nothing', () => {
	assert.equal(computeAudioDurationSeconds(new Uint8Array([1, 2, 3])), undefined)
	assert.equal(computeVideoMetadata(new Uint8Array([1, 2, 3])), undefined)
	assert.deepEqual(computeMediaMetadata(new Uint8Array([1, 2, 3])), {})
	assert.equal(computeAudioDurationSeconds('not bytes'), undefined)
	assert.equal(computeAudioDurationSeconds(new Uint8Array(0)), undefined)
})

test('item 101 control: an MP4 without moov computes nothing', () => {
	const bare = box('ftyp', new TextEncoder().encode('isom0000isom'))
	assert.equal(computeVideoMetadata(bare), undefined)
	assert.equal(computeAudioDurationSeconds(bare), undefined)
})
