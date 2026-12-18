// fix327-c4-media-inspect.test.mjs — batch 3.0.27
// cluster C4-media, media-inspect items:
// - 15 (HB-1073 add. 11, fix1081): MP3 mid-stream
//   resync budget exhausted with bytes unexamined
//   stamped the prefix duration as the file's.
// - 16 (HB-1073 add. 12, fix1082): the AMR walk
//   never judged its landing — a truncated final
//   frame vanished silently and tail junk was
//   counted as frames.
// - 17 (HB-1073 add. 13, fix1083): a track whose
//   hdlr explicitly names a non-video handler
//   (soun/hint) still fed the dimension fallback.
// - 18 (HB-1073 add. 14, fix1084):
//   computeVideoMetadata discarded proven
//   dimensions when the duration left the uint32
//   stamp domain, while computeMediaMetadata kept
//   them on the same bytes.
// Trials fail without the fixes; controls pin the
// honest inputs. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	computeAudioDurationSeconds,
	computeMediaMetadata,
	computeVideoMetadata
} from '../dist/esm/services/media-inspect.js'

// ---- shared builders ---------------------------------------------------------

const concat = (...parts) => {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
	let at = 0
	for (const p of parts) {
		out.set(p, at)
		at += p.length
	}

	return out
}

const mp3Frame = () => {
	// MPEG1 Layer III, 128 kbps, 44100 Hz: 417 bytes, 1152 samples.
	const frame = new Uint8Array(417)
	frame[0] = 0xff
	frame[1] = 0xfb
	frame[2] = 0x90
	return frame
}

const mp3 = (frames) => concat(...Array.from({ length: frames }, () => mp3Frame()))

const FRAME_SECONDS = 1152 / 44100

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

const mvhdV1 = (timescale, duration) => {
	const payload = new Uint8Array(32)
	payload[0] = 1
	payload.set(u32be(timescale), 20)
	payload.set(u32be(Math.floor(duration / 2 ** 32)), 24)
	payload.set(u32be(duration >>> 0), 28)
	return box('mvhd', payload)
}

const tkhd = (width, height) => {
	const payload = new Uint8Array(84)
	// HB-1073 addendum 17 (fix1177): the track_enabled flag
	// (flags byte 3, bit 0) — a flags-0 tkhd is a disabled
	// track and yields no dimensions.
	payload[3] = 1
	payload.set(u32be(width * 65536), 76)
	payload.set(u32be(height * 65536), 80)
	return box('tkhd', payload)
}

const hdlr = (handler) => {
	const payload = new Uint8Array(24)
	payload.set(new TextEncoder().encode(handler), 8)
	return box('hdlr', payload)
}

const trak = (width, height, handler) =>
	box('trak', handler === undefined ? tkhd(width, height) : concat(tkhd(width, height), box('mdia', hdlr(handler))))

const mp4 = (moovPayload) => concat(box('ftyp', new TextEncoder().encode('isom0000isom')), box('moov', moovPayload))

// ---- item 15: MP3 resync budget ------------------------------------------------

test('fix1081: MP3 resync budget exhausted mid-stream mints no prefix duration', () => {
	const whole = mp3(12)
	const expected = computeAudioDurationSeconds(whole)
	assert.ok(Math.abs(expected - 12 * FRAME_SECONDS) < 1e-9, 'control duration present')

	const junked = concat(mp3(2), new Uint8Array(70_000), mp3(10))
	assert.equal(
		computeAudioDurationSeconds(junked),
		undefined,
		'frames behind unexamined junk must not stamp the 2-frame prefix'
	)
})

test('fix1081: MP3 tail junk past the resync budget mints no prefix duration', () => {
	const tailed = concat(mp3(2), new Uint8Array(70_000))
	assert.equal(
		computeAudioDurationSeconds(tailed),
		undefined,
		'budget exhaustion before EOF is indistinguishable from hidden frames'
	)
})

test('fix1081 control: junk within the resync budget still resyncs and tail junk scanned to EOF keeps the duration', () => {
	const whole = mp3(12)
	const expected = computeAudioDurationSeconds(whole)
	const junkedMid = concat(mp3(2), new Uint8Array(200), mp3(10))
	assert.equal(computeAudioDurationSeconds(junkedMid), expected, 'mid-stream junk inside the budget is skipped')
	const junkedTail = concat(mp3(2), new Uint8Array(200))
	assert.ok(
		Math.abs(computeAudioDurationSeconds(junkedTail) - 2 * FRAME_SECONDS) < 1e-9,
		'tail junk examined to EOF within the budget keeps the proven duration'
	)
})

// ---- item 16: AMR tail landing ---------------------------------------------------

const AMR_NB_HEADER = new TextEncoder().encode('#!AMR\n')
const amrFrame = (frameType, size) => {
	const frame = new Uint8Array(size)
	frame[0] = frameType << 3
	return frame
}

test('fix1082: an AMR stream whose final frame is truncated mints no duration', () => {
	// FT7 frames are 32 bytes; the last one carries only 10.
	const truncated = concat(AMR_NB_HEADER, amrFrame(7, 32), amrFrame(7, 32), amrFrame(7, 32), amrFrame(7, 10))
	assert.equal(computeAudioDurationSeconds(truncated), undefined, 'the walk did not land on EOF')
})

test('fix1082: an AMR stream with an ID3v1 tail mints no duration', () => {
	const tag = new Uint8Array(128)
	tag.set(new TextEncoder().encode('TAG'), 0)
	const tailed = concat(AMR_NB_HEADER, amrFrame(7, 32), amrFrame(7, 32), amrFrame(7, 32), tag)
	assert.equal(computeAudioDurationSeconds(tailed), undefined, 'tail bytes the walk cannot account for refuse the stamp')
})

test('fix1082 control: an AMR stream landing exactly on EOF still computes', () => {
	const whole = concat(AMR_NB_HEADER, amrFrame(7, 32), amrFrame(7, 32), amrFrame(7, 32))
	assert.equal(computeAudioDurationSeconds(whole), 0.06)
	const ft0 = concat(AMR_NB_HEADER, ...Array.from({ length: 25 }, () => amrFrame(0, 13)))
	assert.equal(computeAudioDurationSeconds(ft0), 0.5)
})

// ---- item 17: explicit non-video handler ------------------------------------------

test('fix1083: an MP4 whose only track handler is soun carries no video dimensions', () => {
	const audioOnly = mp4(concat(mvhdV0(1000, 5000), trak(640, 480, 'soun')))
	assert.equal(computeVideoMetadata(audioOnly), undefined, 'a soun track is not a video track')
	const media = computeMediaMetadata(audioOnly)
	assert.equal(media.seconds, 5, 'the mvhd duration still stands')
	assert.equal(media.width, undefined)
	assert.equal(media.height, undefined)
})

test('fix1083: an MP4 whose only track handler is hint carries no video dimensions', () => {
	const hintOnly = mp4(concat(mvhdV0(1000, 5000), trak(640, 480, 'hint')))
	assert.equal(computeVideoMetadata(hintOnly), undefined)
	assert.equal(computeMediaMetadata(hintOnly).width, undefined)
})

test('fix1083 control: vide and handler-less tracks still yield dimensions', () => {
	const video = mp4(concat(mvhdV0(1000, 5000), trak(640, 480, 'vide')))
	assert.equal(computeVideoMetadata(video)?.width, 640)
	assert.equal(computeVideoMetadata(video)?.height, 480)
	const handlerless = mp4(concat(mvhdV0(1000, 5000), trak(640, 480, undefined)))
	assert.equal(computeVideoMetadata(handlerless)?.width, 640, 'the fallback still serves a track with no hdlr')
	const mixed = mp4(concat(mvhdV0(1000, 5000), trak(320, 240, 'soun'), trak(1920, 1080, 'vide')))
	assert.equal(computeVideoMetadata(mixed)?.width, 1920, 'the video track wins over the audio track')
})

// ---- item 18: out-of-domain duration keeps dimensions ------------------------------

test('fix1084: computeVideoMetadata keeps proven dimensions when the duration leaves the stamp domain', () => {
	const video = mp4(concat(mvhdV1(1, 5_000_000_000), trak(640, 480, 'vide')))
	const metadata = computeVideoMetadata(video)
	assert.equal(metadata?.width, 640)
	assert.equal(metadata?.height, 480)
	assert.equal(metadata?.seconds, undefined, 'the out-of-domain duration is omitted, never clamped')
	assert.equal(metadata?.durationSeconds, undefined)
	const media = computeMediaMetadata(video)
	assert.equal(media.width, 640, 'the two exported answers agree on the same bytes')
})

test('fix1084: computeVideoMetadata keeps proven dimensions when no duration computes', () => {
	const video = mp4(trak(640, 480, 'vide'))
	const metadata = computeVideoMetadata(video)
	assert.equal(metadata?.width, 640)
	assert.equal(metadata?.height, 480)
	assert.equal(metadata?.seconds, undefined)
})

test('fix1084 control: an in-domain duration still stamps seconds and durationSeconds', () => {
	const video = mp4(concat(mvhdV0(1000, 5000), trak(640, 480, 'vide')))
	const metadata = computeVideoMetadata(video)
	assert.equal(metadata?.seconds, 5)
	assert.equal(metadata?.durationSeconds, 5)
	assert.equal(computeVideoMetadata(mp4(mvhdV0(1000, 5000))), undefined, 'no dimensioned track still answers undefined')
})
