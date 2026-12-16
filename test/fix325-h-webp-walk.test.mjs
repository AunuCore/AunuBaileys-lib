// fix325-h-webp-walk.test.mjs — batch 3.0.25 item 5
// (HB-1004 addendum 281): the WebP walk doors read the
// supplied view's own length/bytes — a subclass with a
// throwing length getter escaped raw, and a view whose
// buffer later mutated was judged on bytes the caller
// no longer held. The doors now judge one intrinsic
// copy. Trials fail without the fix; controls pin
// honest views.

import assert from 'node:assert/strict'
import test from 'node:test'

import { readWebpChunks, webpCanvasSize } from '../dist/esm/services/sticker-exif.js'
import { buildSticker, inspectStickerWebp } from '../dist/esm/services/sticker.js'

const u32le = (n) => new Uint8Array([n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >> 24) & 0xff])

const chunk = (fourcc, payload) => {
	const head = new Uint8Array(8)
	head.set(new TextEncoder().encode(fourcc), 0)
	head.set(u32le(payload.length), 4)
	const pad = payload.length % 2 === 1 ? new Uint8Array([0]) : new Uint8Array(0)
	const out = new Uint8Array(head.length + payload.length + pad.length)
	out.set(head, 0)
	out.set(payload, head.length)
	out.set(pad, head.length + payload.length)
	return out
}

const riff = (...chunks) => {
	const body = chunks.reduce((sum, c) => sum + c.length, 0)
	const out = new Uint8Array(12 + body)
	out.set(new TextEncoder().encode('RIFF'), 0)
	out.set(u32le(4 + body), 4)
	out.set(new TextEncoder().encode('WEBP'), 8)
	let offset = 12
	for (const c of chunks) {
		out.set(c, offset)
		offset += c.length
	}

	return out
}

// VP8L: signature 0x2f, then width-1 (14 bits), height-1
// (14 bits), alpha (1 bit), version (3 bits), plus one
// data byte so the frame body is not header-only.
const vp8l = (width, height) => {
	const bits = (width - 1) | ((height - 1) << 14)
	const payload = new Uint8Array(6)
	payload[0] = 0x2f
	payload[1] = bits & 0xff
	payload[2] = (bits >> 8) & 0xff
	payload[3] = (bits >> 16) & 0xff
	payload[4] = (bits >> 24) & 0xff
	payload[5] = 0x00
	return chunk('VP8L', payload)
}

const honestWebp = () => riff(vp8l(512, 512))

class ThrowingLengthBytes extends Uint8Array {
	get length() {
		throw new Error('length getter boom')
	}
}

test('item 5: readWebpChunks judges a view whose length getter throws', () => {
	const hostile = new ThrowingLengthBytes(honestWebp())
	const chunks = readWebpChunks(hostile)
	assert.equal(chunks.length, 1)
	assert.equal(chunks[0].fourCC, 'VP8L')
})

test('item 5: webpCanvasSize judges a view whose length getter throws', () => {
	const hostile = new ThrowingLengthBytes(honestWebp())
	assert.deepEqual(webpCanvasSize(hostile), { width: 512, height: 512 })
})

test('item 5: inspectStickerWebp judges a view whose length getter throws', () => {
	const hostile = new ThrowingLengthBytes(honestWebp())
	const info = inspectStickerWebp(hostile)
	assert.equal(info.width, 512)
	assert.equal(info.height, 512)
})

test('item 5: buildSticker judges a view whose length getter throws', async () => {
	const hostile = new ThrowingLengthBytes(honestWebp())
	const { createHash } = await import('node:crypto')
	const upload = async (bytes) => ({
		url: 'https://mmg.whatsapp.net/m/abc',
		mimetype: 'image/webp',
		fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()),
		fileEncSha256: new Uint8Array(createHash('sha256').update(bytes).digest()),
		directPath: '/m/abc',
		fileLength: bytes.length
	})
	const built = await buildSticker(upload, hostile, { pack: { packId: 'pack-1', packName: 'Pack', packPublisher: 'Pub' } })
	assert.equal(built.info.width, 512)
	assert.ok(built.bytes.length > hostile.byteLength)
})

test('item 5 control: an honest view still walks', () => {
	assert.deepEqual(webpCanvasSize(honestWebp()), { width: 512, height: 512 })
	assert.equal(readWebpChunks(honestWebp()).length, 1)
})
