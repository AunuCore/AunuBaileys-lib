// fix1466 (HB-1073 addendum 25): a phone-recorded MP4
// stores coded dimensions plus a tkhd/mvhd rotation matrix;
// the display dimensions are the transpose under a
// quarter-turn. The computation stamped the coded aspect
// (a landscape placeholder for a portrait video) and the
// builder refused a host's correct display dimensions as
// contradicted. The movie and track matrices now compose,
// and width/height swap only under an exact axis
// quarter-turn. Trials fail without the fix; controls pin
// identity, 180-degree and non-axis matrices.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { computeMediaMetadata, computeVideoMetadata } from '../dist/esm/services/media-inspect.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

const u32be = (n) => new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff])
const i32be = (n) => u32be(n >>> 0)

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

const ONE = 65536
// Matrix entries in row order a, b, u, c, d, v, x, y, w.
const matrixBytes = (a, b, c, d) => {
	const out = new Uint8Array(36)
	out.set(i32be(a), 0)
	out.set(i32be(b), 4)
	out.set(i32be(c), 12)
	out.set(i32be(d), 16)
	out.set(i32be(0x40000000), 32)
	return out
}
const IDENTITY = matrixBytes(ONE, 0, 0, ONE)
const ROT90 = matrixBytes(0, ONE, -ONE, 0)
const ROT270 = matrixBytes(0, -ONE, ONE, 0)
const ROT180 = matrixBytes(-ONE, 0, 0, -ONE)

const mvhdV0 = (matrix) => {
	const payload = new Uint8Array(100)
	payload.set(u32be(1000), 12)
	payload.set(u32be(5000), 16)
	if (matrix !== undefined) {
		payload.set(matrix, 36)
	}

	return box('mvhd', payload)
}

const mvhdV1 = (matrix) => {
	const payload = new Uint8Array(112)
	payload[0] = 1
	payload.set(u32be(1000), 20)
	new DataView(payload.buffer).setBigUint64(24, 5000n, false)
	if (matrix !== undefined) {
		payload.set(matrix, 48)
	}

	return box('mvhd', payload)
}

const tkhd = (width, height, matrix, version = 0) => {
	const payload = new Uint8Array(version === 1 ? 96 : 84)
	payload[0] = version
	payload[3] = 1
	payload.set(matrix, version === 1 ? 52 : 40)
	const at = version === 1 ? 88 : 76
	payload.set(u32be(width * 65536), at)
	payload.set(u32be(height * 65536), at + 4)
	return box('tkhd', payload)
}

const hdlr = (handler) => {
	const payload = new Uint8Array(24)
	payload.set(new TextEncoder().encode(handler), 8)
	return box('hdlr', payload)
}

const mp4 = (mvhdBox, tkhdBox) =>
	concat(
		box('ftyp', new TextEncoder().encode('isom0000isom')),
		box('moov', concat(mvhdBox, box('trak', concat(tkhdBox, box('mdia', hdlr('vide'))))))
	)

test('fix1466: a tkhd 90-degree rotation transposes the stamped dimensions', () => {
	const meta = computeMediaMetadata(mp4(mvhdV0(IDENTITY), tkhd(640, 480, ROT90)))
	assert.equal(meta.width, 480)
	assert.equal(meta.height, 640)
})

test('fix1466: a tkhd 270-degree rotation on a version-1 track transposes', () => {
	const meta = computeMediaMetadata(mp4(mvhdV0(IDENTITY), tkhd(320, 240, ROT270, 1)))
	assert.equal(meta.width, 240)
	assert.equal(meta.height, 320)
})

test('fix1466: an mvhd rotation alone transposes', () => {
	const meta = computeMediaMetadata(mp4(mvhdV1(ROT90), tkhd(640, 480, IDENTITY)))
	assert.equal(meta.width, 480)
	assert.equal(meta.height, 640)
})

test('fix1466: movie and track quarter-turns compose to 180 and do not swap', () => {
	const meta = computeMediaMetadata(mp4(mvhdV0(ROT90), tkhd(320, 240, ROT90)))
	assert.equal(meta.width, 320, 'the composition is judged, not each matrix alone')
	assert.equal(meta.height, 240)
})

test('fix1466: a 90-degree movie matrix composed with 270 track is identity', () => {
	const meta = computeMediaMetadata(mp4(mvhdV0(ROT90), tkhd(320, 240, ROT270)))
	assert.equal(meta.width, 320)
	assert.equal(meta.height, 240)
})

test('fix1466: the builder stamps display dimensions and accepts them stated', () => {
	const bytes = mp4(mvhdV0(IDENTITY), tkhd(640, 480, ROT90))
	const KEY = new Uint8Array(32).fill(0x33)
	const videoContent = (extra = {}) => ({
		video: {
			url: 'https://mmg.whatsapp.net/m/abc',
			mimetype: 'video/mp4',
			fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()),
			fileEncSha256: computeMediaEncSha256(KEY, 'video', bytes),
			mediaKey: KEY,
			fileLength: bytes.length,
			directPath: '/m/abc',
			mediaBytes: bytes,
			...extra
		}
	})
	const parsed = parseMessageProto(buildMessageProto(videoContent()))
	assert.equal(parsed.content.video.width, 480, 'the unstated build stamps the display width')
	assert.equal(parsed.content.video.height, 640, 'the unstated build stamps the display height')
	const video = computeVideoMetadata(bytes)
	assert.equal(video.width, 480)
	assert.equal(video.height, 640)
	// The host's correct display dimensions must not be refused
	// as contradicted by the coded aspect.
	assert.doesNotThrow(() => buildMessageProto(videoContent({ width: 480, height: 640 })))
	assert.throws(
		() => buildMessageProto(videoContent({ width: 640, height: 480 })),
		(err) => err.code === 'content/invalid-number',
		'the coded aspect is the contradicted claim now'
	)
})

test('fix1466 control: identity matrices keep the coded dimensions', () => {
	const meta = computeMediaMetadata(mp4(mvhdV0(IDENTITY), tkhd(640, 480, IDENTITY)))
	assert.equal(meta.width, 640)
	assert.equal(meta.height, 480)
})

test('fix1466 control: a 180-degree rotation does not swap', () => {
	const meta = computeMediaMetadata(mp4(mvhdV0(IDENTITY), tkhd(640, 480, ROT180)))
	assert.equal(meta.width, 640)
	assert.equal(meta.height, 480)
})

test('fix1466 control: a non-axis matrix claims no transpose', () => {
	const skew = matrixBytes(ONE, ONE, 0, ONE)
	const meta = computeMediaMetadata(mp4(mvhdV0(IDENTITY), tkhd(640, 480, skew)))
	assert.equal(meta.width, 640, 'only an exact axis quarter-turn swaps')
	assert.equal(meta.height, 480)
})

test('fix1466 control: a short mvhd without a matrix leaves the track verdict standing', () => {
	const shortMvhd = (() => {
		const payload = new Uint8Array(20)
		payload.set(u32be(1000), 12)
		payload.set(u32be(5000), 16)
		return box('mvhd', payload)
	})()
	const meta = computeMediaMetadata(mp4(shortMvhd, tkhd(640, 480, ROT90)))
	assert.equal(meta.width, 480, 'an unreadable movie matrix claims nothing; the track quarter-turn stands')
	assert.equal(meta.height, 640)
})
