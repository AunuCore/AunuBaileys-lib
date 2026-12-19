// fix325-coord2-media-seconds.test.mjs — batch 3.0.25
// COORD2 item 101 (HB-1073), builder wiring slice: the
// media builders in message-proto stamp seconds computed
// from the caller's media bytes (the media-inspect
// computation: MP4 mvhd, MP3/AMR/Ogg frame walks, 64 MiB
// input cap, stampable domain [1, 4294967295]) when the
// caller supplies no explicit seconds. An explicit host
// seconds is judged against the computation (fix1442,
// HB-1073 addendum 22); bytes that compute nothing stamp
// no seconds, exactly as before this slice.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

const SHA = new Uint8Array(32).fill(0x11)
const ENC_SHA = new Uint8Array(32).fill(0x22)
const KEY = new Uint8Array(32).fill(0x33)

// HB-957 addendum 6 (COORD13 item 377): a builder holding
// mediaBytes must state claims those bytes prove — the
// fixtures below derive the true hash/length claims
// whenever mediaBytes ride along, so these tests keep
// judging the seconds wiring, not the claim gate.
const trueClaims = (mediaBytes, kind) =>
	mediaBytes instanceof Uint8Array && mediaBytes.length > 0
		? {
				fileSha256: new Uint8Array(createHash('sha256').update(mediaBytes).digest()),
				fileEncSha256: computeMediaEncSha256(KEY, kind, mediaBytes),
				fileLength: mediaBytes.length
			}
		: {}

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

const mp4Video = (timescale, duration) =>
	concat(box('ftyp', new TextEncoder().encode('isom0000isom')), box('moov', concat(mvhdV0(timescale, duration), trak(1280, 720))))

const mp3Frame = () => {
	const frame = new Uint8Array(417)
	frame[0] = 0xff
	frame[1] = 0xfb
	frame[2] = 0x90
	frame[3] = 0x00
	return frame
}

const mp3 = (frames) => concat(...Array.from({ length: frames }, () => mp3Frame()))

const videoContent = (extra = {}) => ({
	video: {
		url: 'https://mmg.whatsapp.net/m/abc',
		mimetype: 'video/mp4',
		fileSha256: SHA,
		fileEncSha256: ENC_SHA,
		mediaKey: KEY,
		fileLength: 12345,
		directPath: '/m/abc',
		...trueClaims(extra.mediaBytes, 'video'),
		...extra
	}
})

const audioContent = (extra = {}) => ({
	audio: {
		url: 'https://mmg.whatsapp.net/m/abc',
		mimetype: 'audio/mpeg',
		fileSha256: SHA,
		fileEncSha256: ENC_SHA,
		mediaKey: KEY,
		fileLength: 41700,
		directPath: '/m/abc',
		...trueClaims(extra.mediaBytes, 'audio'),
		...extra
	}
})

test('item 101 wiring: a video without explicit seconds stamps the MP4-computed duration', () => {
	const bytes = buildMessageProto(videoContent({ mediaBytes: mp4Video(1000, 90500) }))
	const parsed = parseMessageProto(bytes)
	assert.equal(parsed.content.video.seconds, 91, 'the mvhd duration 90.5s stamps as 91 whole seconds')
})

test('item 101 wiring: an audio without explicit seconds stamps the MP3-computed duration', () => {
	const bytes = buildMessageProto(audioContent({ mediaBytes: mp3(100) }))
	const parsed = parseMessageProto(bytes)
	assert.equal(parsed.content.audio.seconds, 3, '100 MP3 frames (2.61s) stamp as 3 whole seconds')
})

test('item 101 wiring: an explicit host seconds is judged against the computation (fix1442)', () => {
	// HB-1073 addendum 22 superseded the addendum-8
	// "explicit seconds wins" reading: a claim the
	// held bytes refute refuses, and 0 is no claim.
	assert.throws(
		() => buildMessageProto(videoContent({ seconds: 7, mediaBytes: mp4Video(1000, 90500) })),
		(error) => error?.code === 'content/invalid-number',
		'the host claim 7 contradicts the computed 91'
	)
	const confirmed = parseMessageProto(buildMessageProto(videoContent({ seconds: 91, mediaBytes: mp4Video(1000, 90500) })))
	assert.equal(confirmed.content.video.seconds, 91, 'the computed value itself confirms')
	const audio = parseMessageProto(buildMessageProto(audioContent({ seconds: 0, mediaBytes: mp3(100) })))
	assert.equal(audio.content.audio.seconds, 3, 'an explicit 0 takes the computed stamp')
})

test('item 101 wiring: bytes that compute nothing stamp no seconds (old behaviour)', () => {
	const video = parseMessageProto(buildMessageProto(videoContent({ mediaBytes: new Uint8Array([1, 2, 3]) })))
	assert.equal(video.content.video.seconds, undefined)
	const audio = parseMessageProto(buildMessageProto(audioContent({ mediaBytes: new Uint8Array([1, 2, 3]) })))
	assert.equal(audio.content.audio.seconds, undefined)
	const bare = parseMessageProto(buildMessageProto(videoContent()))
	assert.equal(bare.content.video.seconds, undefined, 'no bytes and no explicit seconds: the pre-slice shape')
})

test('item 101 wiring: an out-of-domain computed duration stamps nothing', () => {
	const ceiling = parseMessageProto(buildMessageProto(videoContent({ mediaBytes: mp4Video(1, 4294967295) })))
	assert.equal(ceiling.content.video.seconds, 4294967295, 'the ceiling itself is stampable')
	// mvhd version 1 carries a 64-bit duration: one second
	// past the stampable ceiling computes nothing stampable.
	const mvhdV1 = (timescale, duration) => {
		const payload = new Uint8Array(32)
		payload[0] = 1
		payload.set(u32be(timescale), 20)
		payload.set(u32be(Math.floor(duration / 2 ** 32)), 24)
		payload.set(u32be(duration >>> 0), 28)
		return box('mvhd', payload)
	}
	const overBytes = concat(
		box('ftyp', new TextEncoder().encode('isom0000isom')),
		box('moov', concat(mvhdV1(1, 4294967296), trak(1280, 720)))
	)
	const over = parseMessageProto(buildMessageProto(videoContent({ mediaBytes: overBytes })))
	assert.equal(over.content.video.seconds, undefined, 'past the ceiling the stamp is omitted, never clamped')
})

test('item 101 wiring: a non-byte mediaBytes refuses structured', () => {
	assert.throws(
		() => buildMessageProto(audioContent({ mediaBytes: 'not bytes' })),
		(error) => error?.code === 'content/invalid-bytes',
		'a string mediaBytes is a caller shape error, not a silent no-computation'
	)
})

test('item 101 wiring: the computed stamp survives relay through the parsed content', () => {
	const first = parseMessageProto(buildMessageProto(audioContent({ mediaBytes: mp3(100) })))
	assert.equal(first.content.audio.seconds, 3)
	assert.equal(first.content.audio.mediaBytes, undefined, 'the computation source never rides the parsed content')
	const relayed = parseMessageProto(buildMessageProto(first.content))
	assert.equal(relayed.content.audio.seconds, 3, 'the relay re-encodes the stamped seconds')
})
