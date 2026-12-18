// fix325-coord13-builder-mediabytes.test.mjs — COORD13 (batch 3.0.25)
//
// Item 377 (HB-957 addendum 6): the media builders stamped
//   seconds/dimensions computed from the caller's
//   mediaBytes, but a fileSha256 / fileLength /
//   fileEncSha256 those same bytes refute encoded
//   verbatim into a proto no downloader could verify.
//   Claims the held bytes refute now refuse structured
//   at the build writer and at the quoted-preview
//   (relay) writer; true claims encode as before.
//
// Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

const KEY = new Uint8Array(32).fill(0x33)
const WRONG_SHA = new Uint8Array(32).fill(0x11)
const WRONG_ENC = new Uint8Array(32).fill(0x22)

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
const mp3Frame = () => {
	const frame = new Uint8Array(417)
	frame[0] = 0xff
	frame[1] = 0xfb
	frame[2] = 0x90
	return frame
}
const mp3 = (frames) => concat(...Array.from({ length: frames }, () => mp3Frame()))

const trueClaims = (mediaBytes, kind) => ({
	fileSha256: new Uint8Array(createHash('sha256').update(mediaBytes).digest()),
	fileEncSha256: computeMediaEncSha256(KEY, kind, mediaBytes),
	fileLength: mediaBytes.length
})

const videoContent = (claims, extra = {}) => ({
	video: {
		url: 'https://mmg.whatsapp.net/m/abc',
		mimetype: 'video/mp4',
		mediaKey: KEY,
		directPath: '/m/abc',
		...claims,
		...extra
	}
})

const audioContent = (claims, extra = {}) => ({
	audio: {
		url: 'https://mmg.whatsapp.net/m/abc',
		mimetype: 'audio/mpeg',
		mediaKey: KEY,
		directPath: '/m/abc',
		...claims,
		...extra
	}
})

const hasCode = (code) => (err) => err && err.code === code

test('item 377 (HB-957 add. 6): a video whose fileLength the mediaBytes refute refuses', () => {
	const bytes = mp4Video()
	assert.throws(
		() => buildMessageProto(videoContent({ ...trueClaims(bytes, 'video'), fileLength: 12345 }, { mediaBytes: bytes })),
		hasCode('content/invalid-number')
	)
})

test('item 377 (HB-957 add. 6): a video whose fileSha256 the mediaBytes refute refuses', () => {
	const bytes = mp4Video()
	assert.throws(
		() => buildMessageProto(videoContent({ ...trueClaims(bytes, 'video'), fileSha256: WRONG_SHA }, { mediaBytes: bytes })),
		hasCode('content/invalid-bytes')
	)
})

test('item 377 (HB-957 add. 6): a video whose fileEncSha256 the mediaBytes refute refuses', () => {
	const bytes = mp4Video()
	assert.throws(
		() => buildMessageProto(videoContent({ ...trueClaims(bytes, 'video'), fileEncSha256: WRONG_ENC }, { mediaBytes: bytes })),
		hasCode('content/invalid-bytes')
	)
})

test('item 377 (HB-957 add. 6): an audio with refuted claims refuses the same way', () => {
	const bytes = mp3(2)
	assert.throws(
		() => buildMessageProto(audioContent({ ...trueClaims(bytes, 'audio'), fileLength: 99999 }, { mediaBytes: bytes })),
		hasCode('content/invalid-number')
	)
	assert.throws(
		() => buildMessageProto(audioContent({ ...trueClaims(bytes, 'audio'), fileSha256: WRONG_SHA }, { mediaBytes: bytes })),
		hasCode('content/invalid-bytes')
	)
})

test('item 377 control: true claims encode and stamp the computed facts', () => {
	const bytes = mp4Video()
	const parsed = parseMessageProto(buildMessageProto(videoContent(trueClaims(bytes, 'video'), { mediaBytes: bytes })))
	assert.equal(parsed.content.video.seconds, 5)
	assert.equal(parsed.content.video.width, 640)
	assert.equal(parsed.content.video.fileLength, bytes.length)
})

test('item 377 control: without mediaBytes the stated claims encode verbatim', () => {
	const parsed = parseMessageProto(
		buildMessageProto(videoContent({ fileSha256: WRONG_SHA, fileEncSha256: WRONG_ENC, fileLength: 12345 }))
	)
	assert.equal(parsed.content.video.fileLength, 12345)
})

test('item 377 (HB-957 add. 6): the quoted-preview writer refuses a refuted fileLength', () => {
	const bytes = mp4Video()
	const content = {
		extendedText: {
			text: 'kutip',
			quoted: {
				id: 'QMSG1',
				chat: '628111@s.whatsapp.net',
				sender: '628222@s.whatsapp.net',
				stub: videoContent({ ...trueClaims(bytes, 'video'), fileLength: 12345 }, { mediaBytes: bytes })
			}
		}
	}
	assert.throws(() => buildMessageProto(content), hasCode('content/invalid-number'))
})

test('item 377 control: the quoted preview with true claims builds', () => {
	const bytes = mp4Video()
	const content = {
		extendedText: {
			text: 'kutip',
			quoted: {
				id: 'QMSG1',
				chat: '628111@s.whatsapp.net',
				sender: '628222@s.whatsapp.net',
				stub: videoContent(trueClaims(bytes, 'video'), { mediaBytes: bytes })
			}
		}
	}
	const parsed = parseMessageProto(buildMessageProto(content))
	assert.equal(parsed.content.extendedText.quoted.stub.video.fileLength, bytes.length)
})
