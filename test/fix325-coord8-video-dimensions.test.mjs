// fix325-coord8-video-dimensions.test.mjs — batch
// 3.0.25 COORD8 item 346 (HB-1073 addendum 8): the
// video builder stamped seconds computed from
// mediaBytes but left width/height purely
// caller-stated — absent dimensions encoded nothing
// and a contradicting 1×1 stamped verbatim while the
// builder held the refuting bytes. Absent dimensions
// now stamp the computed ones; stated dimensions the
// bytes refute refuse structured. Fully offline.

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
// fixture derives the true hash/length claims whenever
// mediaBytes ride along, so these tests keep judging
// the dimensions wiring, not the claim gate.
const trueClaims = (mediaBytes) =>
	mediaBytes instanceof Uint8Array && mediaBytes.length > 0
		? {
				fileSha256: new Uint8Array(createHash('sha256').update(mediaBytes).digest()),
				fileEncSha256: computeMediaEncSha256(KEY, 'video', mediaBytes),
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

const mp4Video = () =>
	concat(
		box('ftyp', new TextEncoder().encode('isom0000isom')),
		box('moov', concat(mvhdV0(1000, 5000), box('trak', concat(tkhd(640, 480), box('mdia', hdlr('vide'))))))
	)

const videoContent = (extra = {}) => ({
	video: {
		url: 'https://mmg.whatsapp.net/m/abc',
		mimetype: 'video/mp4',
		fileSha256: SHA,
		fileEncSha256: ENC_SHA,
		mediaKey: KEY,
		fileLength: 12345,
		directPath: '/m/abc',
		...trueClaims(extra.mediaBytes),
		...extra
	}
})

const hasCode = (code) => (err) => err && err.code === code

test('item 346: absent dimensions stamp the dimensions computed from mediaBytes', () => {
	const parsed = parseMessageProto(buildMessageProto(videoContent({ mediaBytes: mp4Video() })))
	assert.equal(parsed.content.video.seconds, 5, 'the computed seconds still stamp')
	assert.equal(parsed.content.video.width, 640)
	assert.equal(parsed.content.video.height, 480)
})

test('item 346: a stated dimension the bytes refute refuses structured', () => {
	assert.throws(() => buildMessageProto(videoContent({ mediaBytes: mp4Video(), width: 1, height: 1 })), hasCode('content/invalid-number'))
	assert.throws(() => buildMessageProto(videoContent({ mediaBytes: mp4Video(), height: 999 })), hasCode('content/invalid-number'))
})

test('item 346: a stated dimension the bytes confirm stamps, the absent one fills', () => {
	const parsed = parseMessageProto(buildMessageProto(videoContent({ mediaBytes: mp4Video(), width: 640 })))
	assert.equal(parsed.content.video.width, 640)
	assert.equal(parsed.content.video.height, 480, 'the absent height fills from the bytes')
})

test('item 346 control: without mediaBytes the stated dimensions stamp verbatim', () => {
	const parsed = parseMessageProto(buildMessageProto(videoContent({ width: 320, height: 240 })))
	assert.equal(parsed.content.video.width, 320)
	assert.equal(parsed.content.video.height, 240)
})

test('item 346 control: bytes computing no dimensions leave stated ones standing', () => {
	const parsed = parseMessageProto(buildMessageProto(videoContent({ mediaBytes: new Uint8Array([1, 2, 3]), width: 320, height: 240 })))
	assert.equal(parsed.content.video.width, 320)
	assert.equal(parsed.content.video.height, 240)
})
