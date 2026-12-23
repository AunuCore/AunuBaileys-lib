// fix310-1699-media-mimetype-container-agreement.test.mjs
// — HB-957 addendum 8 (batch 3.1.0 G3 item 31): the
// media core judged the mimetype only by its type
// domain, stamping JPEG bytes as image/png and MP3
// bytes as audio/ogg beside the MP3 duration. The
// claim is now judged against the container the held
// bytes prove; unproven bytes leave it standing. Fully
// offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { sniffMediaContainer } from '../dist/esm/services/media-inspect.js'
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
const jpegOf = (width, height) => {
	const app0 = new Uint8Array([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00])
	const sof = new Uint8Array(19)
	sof[0] = 0xff
	sof[1] = 0xc0
	sof[2] = 0x00
	sof[3] = 0x11
	sof[4] = 0x08
	sof[5] = (height >> 8) & 0xff
	sof[6] = height & 0xff
	sof[7] = (width >> 8) & 0xff
	sof[8] = width & 0xff
	sof[9] = 0x03
	sof.set([0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01], 10)
	return concat(new Uint8Array([0xff, 0xd8]), app0, sof, new Uint8Array([0xff, 0xd9]))
}
const mp3Frame = () => {
	const frame = new Uint8Array(417)
	frame[0] = 0xff
	frame[1] = 0xfb
	frame[2] = 0x90
	return frame
}
const mp3 = concat(...Array.from({ length: 38 }, () => mp3Frame()))
const jpeg = jpegOf(640, 480)
const claims = (bytes, kind) => ({
	fileSha256: sha256(bytes),
	fileEncSha256: computeMediaEncSha256(KEY, kind, bytes),
	fileLength: bytes.length,
	mediaBytes: bytes
})
const imageWith = (mimetype) => ({
	image: { url: 'https://mmg.whatsapp.net/m/abc', mimetype, mediaKey: KEY, directPath: '/m/abc', ...claims(jpeg, 'image') }
})
const audioWith = (mimetype) => ({
	audio: { url: 'https://mmg.whatsapp.net/m/abc', mimetype, mediaKey: KEY, directPath: '/m/abc', ...claims(mp3, 'audio') }
})

test('fix1699: the sniff proves the container the bytes carry', () => {
	assert.equal(sniffMediaContainer(jpeg)?.container, 'jpeg')
	assert.equal(sniffMediaContainer(mp3)?.container, 'mp3')
	assert.equal(sniffMediaContainer(new Uint8Array([1, 2, 3, 4, 5])), undefined, 'unproven bytes answer nothing')
})

test('fix1699: JPEG bytes stamped image/png refuse structured', () => {
	assert.throws(
		() => buildMessageProto(imageWith('image/png')),
		(err) => err && err.code === 'content/invalid-mimetype',
		'the container the bytes prove refutes the claim'
	)
	const parsed = parseMessageProto(buildMessageProto(imageWith('image/jpeg')))
	assert.equal(parsed.content.image.mimetype, 'image/jpeg', 'control: the agreeing claim stands')
})

test('fix1699: MP3 bytes stamped audio/ogg refuse structured', () => {
	assert.throws(
		() => buildMessageProto(audioWith('audio/ogg; codecs=opus')),
		(err) => err && err.code === 'content/invalid-mimetype'
	)
	const parsed = parseMessageProto(buildMessageProto(audioWith('audio/mpeg')))
	assert.equal(parsed.content.audio.mimetype, 'audio/mpeg')
	assert.equal(parsed.content.audio.seconds, 1, 'the MP3 duration stamps beside its own container name')
})

test('fix1699: unproven bytes leave the domain-checked claim standing', () => {
	const blob = new Uint8Array([9, 8, 7, 6, 5, 4, 3, 2, 1])
	const parsed = parseMessageProto(buildMessageProto({
		image: { url: 'https://mmg.whatsapp.net/m/abc', mimetype: 'image/png', mediaKey: KEY, directPath: '/m/abc', ...claims(blob, 'image') }
	}))
	assert.equal(parsed.content.image.mimetype, 'image/png', 'no proven container, no refutation')
})
