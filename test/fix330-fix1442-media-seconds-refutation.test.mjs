// fix1442 (HB-1073 addendum 22): mediaSecondsOf stamped
// an explicit caller seconds verbatim while holding
// mediaBytes proving another duration — 9999, 1 and 0
// all encoded over bytes proving 3 seconds. An
// explicit claim the computed duration refutes now
// refuses structured, an explicit 0 takes the computed
// stamp like an absent claim, and bytes proving no
// duration leave the claim standing.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

const SHA = new Uint8Array(32).fill(0x11)
const ENC_SHA = new Uint8Array(32).fill(0x22)
const KEY = new Uint8Array(32).fill(0x33)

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
	const payload = new Uint8Array(84)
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

// mvhd 90500/1000 = 90.5s, stamps 91 whole seconds.
const mp4Video = () =>
	concat(
		box('ftyp', new TextEncoder().encode('isom0000isom')),
		box('moov', concat(mvhdV0(1000, 90500), box('trak', concat(tkhd(640, 480), box('mdia', hdlr('vide'))))))
	)

const mp3Frame = () => {
	const frame = new Uint8Array(417)
	frame[0] = 0xff
	frame[1] = 0xfb
	frame[2] = 0x90
	frame[3] = 0x00
	return frame
}

// 100 frames = 2.61s, stamps 3 whole seconds.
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

const hasCode = (code) => (err) => err && err.code === code

test('fix1442: an explicit seconds the bytes refute refuses structured', () => {
	assert.throws(() => buildMessageProto(videoContent({ seconds: 42, mediaBytes: mp4Video() })), hasCode('content/invalid-number'))
	assert.throws(() => buildMessageProto(audioContent({ seconds: 9999, mediaBytes: mp3(100) })), hasCode('content/invalid-number'))
	assert.throws(() => buildMessageProto(audioContent({ seconds: 1, mediaBytes: mp3(100) })), hasCode('content/invalid-number'), 'below the computed duration refutes too')
})

test('fix1442: an explicit 0 takes the computed stamp like an absent claim', () => {
	assert.equal(parseMessageProto(buildMessageProto(videoContent({ seconds: 0, mediaBytes: mp4Video() }))).content.video.seconds, 91)
	assert.equal(parseMessageProto(buildMessageProto(audioContent({ seconds: 0, mediaBytes: mp3(100) }))).content.audio.seconds, 3)
})

test('fix1442: an explicit 0 without a computed duration stamps nothing', () => {
	assert.equal(parseMessageProto(buildMessageProto(videoContent({ seconds: 0 }))).content.video.seconds, undefined)
	assert.equal(parseMessageProto(buildMessageProto(videoContent({ seconds: 0, mediaBytes: new Uint8Array([1, 2, 3]) }))).content.video.seconds, undefined)
})

test('fix1442: a wire seconds of 0 reads as absent at parse', () => {
	const inner = new ProtoWriter()
		.stringField(1, 'https://mmg.whatsapp.net/v/aaa')
		.stringField(2, 'video/mp4')
		.bytesField(3, SHA)
		.varintField(4, 100)
		.varintField(5, 0)
		.bytesField(6, KEY)
		.bytesField(11, ENC_SHA)
		.stringField(13, '/v/aaa')
		.finish()
	const wire = new ProtoWriter().bytesField(9, inner).finish()
	assert.equal(parseMessageProto(wire).content.video.seconds, undefined)
})

test('fix1442 control: a confirmed or unrefuted explicit seconds stands', () => {
	assert.equal(parseMessageProto(buildMessageProto(videoContent({ seconds: 91, mediaBytes: mp4Video() }))).content.video.seconds, 91, 'the computed value itself confirms')
	assert.equal(parseMessageProto(buildMessageProto(audioContent({ seconds: 3, mediaBytes: mp3(100) }))).content.audio.seconds, 3)
	assert.equal(parseMessageProto(buildMessageProto(videoContent({ seconds: 7, mediaBytes: new Uint8Array([1, 2, 3]) }))).content.video.seconds, 7, 'uncomputable bytes leave the claim standing')
	assert.equal(parseMessageProto(buildMessageProto(videoContent({ seconds: 7 }))).content.video.seconds, 7, 'no bytes: the claim stands')
	assert.equal(parseMessageProto(buildMessageProto(videoContent({ mediaBytes: mp4Video() }))).content.video.seconds, 91, 'absent still stamps the computed duration')
})
