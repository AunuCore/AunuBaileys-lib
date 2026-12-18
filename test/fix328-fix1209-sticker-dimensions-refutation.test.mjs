// fix328-fix1209 — HB-1073 addendum 21: the sticker
// builder stamped caller width/height/isAnimated
// verbatim while holding mediaBytes that refuted them
// (a static 512x512 WebP encoded as 100x100 animated),
// and stamped no dimensions when the caller stated none
// although the bytes proved the canvas. The sticker
// builder now takes the video builder's addendum 8
// discipline against the WebP canvas/animation the tree
// computes in-library: absent facts stamp the computed
// ones, refuted facts refuse structured, and bytes that
// prove no canvas leave caller claims standing.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

const concat = (...parts) => {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
	let at = 0
	for (const p of parts) {
		out.set(p, at)
		at += p.length
	}

	return out
}
const KEY = new Uint8Array(32).fill(0x33)
const vp8lData = (width, height) => {
	const data = new Uint8Array(6)
	data[0] = 0x2f
	const bits = ((width - 1) | ((height - 1) << 14)) >>> 0
	data[1] = bits & 0xff
	data[2] = (bits >>> 8) & 0xff
	data[3] = (bits >>> 16) & 0xff
	data[4] = (bits >>> 24) & 0xff
	data[5] = 0x00
	return data
}
const chunkBytes = (fourCC, data) => {
	const out = new Uint8Array(8 + data.length + (data.length % 2))
	out.set(new TextEncoder().encode(fourCC), 0)
	out[4] = data.length & 0xff
	out[5] = (data.length >>> 8) & 0xff
	out[6] = (data.length >>> 16) & 0xff
	out[7] = (data.length >>> 24) & 0xff
	out.set(data, 8)
	return out
}
const riffWrap = (chunks) => {
	const body = concat(new TextEncoder().encode('WEBP'), ...chunks)
	const out = new Uint8Array(8 + body.length)
	out.set(new TextEncoder().encode('RIFF'), 0)
	out[4] = body.length & 0xff
	out[5] = (body.length >>> 8) & 0xff
	out[6] = (body.length >>> 16) & 0xff
	out[7] = (body.length >>> 24) & 0xff
	out.set(body, 8)
	return out
}
const webp512 = riffWrap([chunkBytes('VP8L', vp8lData(512, 512))])

const stickerContent = (extra = {}) => ({
	sticker: {
		url: 'https://mmg.whatsapp.net/m/abc',
		mimetype: 'image/webp',
		fileSha256: new Uint8Array(createHash('sha256').update(webp512).digest()),
		fileEncSha256: computeMediaEncSha256(KEY, 'sticker', webp512),
		mediaKey: KEY,
		fileLength: webp512.length,
		directPath: '/m/abc',
		mediaBytes: webp512,
		...extra
	}
})
const stickerParsed = (content) => parseMessageProto(buildMessageProto(content)).content.sticker ?? {}
const throwsCode = (fn, code) => {
	try {
		fn()
	} catch (err) {
		return err !== null && typeof err === 'object' && err.code === code
	}

	return false
}

test('HB-1073 add. 21: dimensions the WebP bytes refute refuse structured', () => {
	assert.ok(throwsCode(() => buildMessageProto(stickerContent({ width: 100, height: 100 })), 'content/invalid-number'))
	assert.ok(throwsCode(() => buildMessageProto(stickerContent({ width: 512, height: 100 })), 'content/invalid-number'))
})

test('HB-1073 add. 21: isAnimated the WebP bytes refute refuses structured', () => {
	assert.ok(throwsCode(() => buildMessageProto(stickerContent({ isAnimated: true })), 'content/invalid-boolean'))
})

test('HB-1073 add. 21: absent dimensions stamp the computed canvas', () => {
	const sticker = stickerParsed(stickerContent())
	assert.equal(sticker.width, 512)
	assert.equal(sticker.height, 512)
	assert.notEqual(sticker.isAnimated, true, 'a static canvas stamps no animation')
})

test('HB-1073 add. 21 controls: confirming claims and byte-less claims stand', () => {
	const confirming = stickerParsed(stickerContent({ width: 512, height: 512 }))
	assert.equal(confirming.width, 512)
	assert.equal(confirming.height, 512)
	const noBytes = stickerContent({ width: 100, height: 100 })
	delete noBytes.sticker.mediaBytes
	noBytes.sticker.fileSha256 = new Uint8Array(32).fill(0x11)
	noBytes.sticker.fileEncSha256 = new Uint8Array(32).fill(0x22)
	noBytes.sticker.fileLength = 12345
	const stated = stickerParsed(noBytes)
	assert.equal(stated.width, 100, 'without bytes the caller claim stands')
	assert.equal(stated.height, 100)
})
