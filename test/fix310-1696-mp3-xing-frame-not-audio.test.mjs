// fix310-1696-mp3-xing-frame-not-audio.test.mjs —
// HB-1073 addendum 26 (batch 3.1.0 G3 item 28): the
// MP3 frame walk counted a Xing/Info/VBRI header frame
// as 1152 audio samples, overstating the duration by
// one frame and refusing the caller's true explicit
// seconds at the second boundary. The header frame now
// confirms the chain without contributing samples, and
// LAME delay/padding samples leave the total. Fully
// offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { computeAudioDurationSeconds, computeMediaMetadata } from '../dist/esm/services/media-inspect.js'
import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

const KEY = new Uint8Array(32).fill(7)
const sha256 = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
const concat = (...parts) => {
	const total = parts.reduce((n, p) => n + p.length, 0)
	const buf = new Uint8Array(total)
	let at = 0
	for (const p of parts) {
		buf.set(p, at)
		at += p.length
	}
	return buf
}
const mp3Frame = () => {
	const frame = new Uint8Array(417)
	frame[0] = 0xff
	frame[1] = 0xfb
	frame[2] = 0x90
	return frame
}
const xingFrame = () => {
	const frame = mp3Frame()
	frame.set([0x58, 0x69, 0x6e, 0x67], 36) // 'Xing' at the MPEG-1 stereo offset
	return frame
}
const vbriFrame = () => {
	const frame = mp3Frame()
	frame.set([0x56, 0x42, 0x52, 0x49], 36) // 'VBRI' at its fixed offset
	return frame
}
const mp3Of = (frames) => concat(...Array.from({ length: frames }, () => mp3Frame()))
const FRAME_SECONDS = 1152 / 44100

test('fix1696: a Xing header frame contributes no audio samples', () => {
	const control = computeAudioDurationSeconds(mp3Of(38))
	const treatment = computeAudioDurationSeconds(concat(xingFrame(), mp3Of(38)))
	assert.ok(Math.abs(control - 38 * FRAME_SECONDS) < 1e-9)
	assert.ok(Math.abs(treatment - control) < 1e-9, 'Xing + 38 audio frames measures the 38 audio frames')
	assert.equal(computeMediaMetadata(concat(xingFrame(), mp3Of(38))).seconds, 1, 'the stamp no longer crosses the second boundary')
})

test('fix1696: a VBRI header frame contributes no audio samples', () => {
	const treatment = computeAudioDurationSeconds(concat(vbriFrame(), mp3Of(38)))
	assert.ok(Math.abs(treatment - 38 * FRAME_SECONDS) < 1e-9)
})

test('fix1696: LAME delay and padding samples leave the duration', () => {
	const frame = xingFrame()
	// Xing flags 0 at offset 40, LAME tag at offset 44,
	// delay/padding packed at tag bytes 21-23.
	frame.set([0x4c, 0x41, 0x4d, 0x45], 44) // 'LAME'
	const delay = 1105
	const padding = 1000
	frame[44 + 21] = delay >> 4
	frame[44 + 22] = ((delay & 0x0f) << 4) | (padding >> 8)
	frame[44 + 23] = padding & 0xff
	const treatment = computeAudioDurationSeconds(concat(frame, mp3Of(38)))
	const expected = (38 * 1152 - (delay + padding)) / 44100
	assert.ok(Math.abs(treatment - expected) < 1e-9, 'the silent encoder samples are excluded')
})

test('fix1696: the builder accepts the true explicit seconds beside Xing bytes', () => {
	const bytes = concat(xingFrame(), mp3Of(38))
	const audioWith = (seconds) => ({
		audio: {
			url: 'https://mmg.whatsapp.net/m/abc',
			mimetype: 'audio/mpeg',
			mediaKey: KEY,
			directPath: '/m/abc',
			fileSha256: sha256(bytes),
			fileEncSha256: computeMediaEncSha256(KEY, 'audio', bytes),
			fileLength: bytes.length,
			mediaBytes: bytes,
			...(seconds !== undefined ? { seconds } : {})
		}
	})
	const parsed = parseMessageProto(buildMessageProto(audioWith(1)))
	assert.equal(parsed.content.audio.seconds, 1, 'the true claim stands')
	assert.throws(
		() => buildMessageProto(audioWith(2)),
		(err) => err && err.code === 'content/invalid-number',
		'the overstated claim is the one refused now'
	)
	const stamped = parseMessageProto(buildMessageProto(audioWith(undefined)))
	assert.equal(stamped.content.audio.seconds, 1, 'the computed stamp is the audio duration')
})
