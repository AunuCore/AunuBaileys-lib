// fix325-h-metadata-domains.test.mjs — batch 3.0.25
// items 269, 270, 271 (HB-1073 addenda 1, 2, 3): a
// computed MP4 duration could leave the encoder's
// uint32 seconds domain, a lone false MP3 sync
// minted a one-frame duration (shadowing an MP4's
// real one), and an 8-byte tkhd payload produced
// dimensions without any structure judgement.
// Trials fail without the fixes; controls pin the
// lawful shapes.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	computeAudioDurationSeconds,
	computeMediaMetadata,
	computeVideoMetadata
} from '../dist/esm/services/media-inspect.js'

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

const tkhd = (width, height, version = 0, payloadLength) => {
	// HB-1073 addendum 10: standard layout lengths and
	// width offsets (v0: 84/76, v1: 96/88).
	const length = payloadLength ?? (version === 1 ? 96 : 84)
	const payload = new Uint8Array(length)
	payload[0] = version
	payload[3] = 1 // track_enabled (HB-1073 add. 17)
	const widthOffset = version === 1 ? 88 : 76
	if (length >= widthOffset + 8) {
		payload.set(u32be(width * 65536), widthOffset)
		payload.set(u32be(height * 65536), widthOffset + 4)
	}

	return box('tkhd', payload)
}

const hdlr = (handler) => {
	const payload = new Uint8Array(24)
	payload.set(new TextEncoder().encode(handler), 8)
	return box('hdlr', payload)
}

const trak = (tkhdBox) => box('trak', concat(tkhdBox, box('mdia', hdlr('vide'))))

const mp4 = (moovPayload) => concat(box('ftyp', new TextEncoder().encode('isom0000isom')), box('moov', moovPayload))

const mp3Frame = () => {
	const frame = new Uint8Array(417)
	frame[0] = 0xff
	frame[1] = 0xfb
	frame[2] = 0x90
	return frame
}

// ---- item 269: uint32 seconds domain --------------------------------------------------------------------------------

test('item 269: an out-of-domain MP4 duration is omitted, dimensions stand', () => {
	const video = mp4(concat(mvhdV1(1, 8589934592), trak(tkhd(640, 360))))
	// Batch 3.0.27 (HB-1073 add.14): proven dimensions stand with
	// the out-of-domain duration omitted, aligned with
	// computeMediaMetadata below.
	const videoMetadata = computeVideoMetadata(video)
	assert.equal(videoMetadata?.width, 640)
	assert.equal(videoMetadata?.height, 360)
	assert.equal(videoMetadata?.seconds, undefined)
	assert.equal(computeAudioDurationSeconds(video), undefined)
	const metadata = computeMediaMetadata(video)
	assert.equal(metadata.seconds, undefined)
	assert.equal(metadata.durationSeconds, undefined)
	assert.equal(metadata.width, 640)
	assert.equal(metadata.height, 360)
})

test('item 269 control: an in-domain duration still stamps', () => {
	const video = mp4(concat(mvhdV0(1000, 5000), trak(tkhd(640, 360))))
	assert.equal(computeVideoMetadata(video)?.seconds, 5)
	assert.equal(computeAudioDurationSeconds(video), 5)
})

// ---- item 270: two-frame MP3 confirmation -----------------------------------------------------------------------------

test('item 270: a lone MP3 frame mints no duration', () => {
	assert.equal(computeAudioDurationSeconds(mp3Frame()), undefined)
})

test('item 270: a false sync inside an MP4 free box does not shadow the mvhd duration', () => {
	const video = concat(
		box('ftyp', new TextEncoder().encode('isom0000isom')),
		box('free', mp3Frame()),
		box('moov', concat(mvhdV0(1000, 42000), trak(tkhd(640, 360))))
	)
	assert.equal(computeAudioDurationSeconds(video), 42)
})

test('item 270 control: two consecutive frames still compute', () => {
	const seconds = computeAudioDurationSeconds(concat(mp3Frame(), mp3Frame()))
	assert.ok(Math.abs(seconds - (2 * 1152) / 44100) < 1e-9, `got ${seconds}`)
})

// ---- item 271: tkhd structure judgement ---------------------------------------------------------------------------------

test('item 271: an 8-byte tkhd payload names no dimensions', () => {
	const payload = new Uint8Array(8)
	payload.set(u32be(320 * 65536), 0)
	payload.set(u32be(240 * 65536), 4)
	const video = mp4(concat(mvhdV0(1000, 5000), trak(box('tkhd', payload))))
	assert.equal(computeVideoMetadata(video), undefined)
	assert.equal(computeMediaMetadata(video).width, undefined)
})

test('item 271: a tkhd with an unassigned version names no dimensions', () => {
	const payload = new Uint8Array(104)
	payload[0] = 7
	payload.set(u32be(640 * 65536), 96)
	payload.set(u32be(360 * 65536), 100)
	const video = mp4(concat(mvhdV0(1000, 5000), trak(box('tkhd', payload))))
	assert.equal(computeVideoMetadata(video), undefined)
})

test('item 271: a short v1 tkhd names no dimensions', () => {
	const payload = new Uint8Array(92)
	payload[0] = 1
	payload.set(u32be(640 * 65536), 84)
	payload.set(u32be(360 * 65536), 88)
	const video = mp4(concat(mvhdV0(1000, 5000), trak(box('tkhd', payload))))
	assert.equal(computeVideoMetadata(video), undefined)
})

test('item 271 control: structured v0 and v1 tkhd still judge', () => {
	assert.equal(computeVideoMetadata(mp4(concat(mvhdV0(1000, 5000), trak(tkhd(640, 360, 0)))))?.width, 640)
	assert.equal(computeVideoMetadata(mp4(concat(mvhdV0(1000, 5000), trak(tkhd(800, 450, 1)))))?.height, 450)
})
