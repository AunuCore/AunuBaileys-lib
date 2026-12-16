// fix314-f3-media.test.mjs — 3.0.14 regression tests for the item
// filed after the fix campaign closed:
// - HB-1004 add. 50: refreshMediaConn returned its own cache
//   object (caller mutation poisoned host/auth/ttl for later
//   uploads), buildSticker handed the upload port the same bytes
//   object it returned, and the sticker/sound-sticker content
//   aliased the returned sticker/audio objects.
//
// Fully offline: fake ports + fake fetches only.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { MediaService } from '../dist/esm/services/media.js'
import { buildSoundSticker } from '../dist/esm/services/sound-sticker.js'
import { buildSticker } from '../dist/esm/services/sticker.js'

const makeSvc = () => {
	const fetches = []
	let queries = 0
	const port = {
		query: async () => {
			queries += 1
			return {
				tag: 'iq',
				attrs: { type: 'result' },
				content: [
					{
						tag: 'media_conn',
						attrs: { auth: 'AUTH-REAL', ttl: '3600' },
						content: [{ tag: 'host', attrs: { hostname: 'mmg.whatsapp.net' } }]
					}
				]
			}
		},
		onNode: () => () => {},
		sendNode: () => {}
	}
	const fetchFn = async (url) => {
		fetches.push(url)
		const body = new TextEncoder().encode(
			JSON.stringify({ direct_path: '/v/abc', url: 'https://mmg.whatsapp.net/v/abc' })
		)
		return {
			ok: true,
			status: 200,
			headers: { get: () => null },
			body: new ReadableStream({
				start(c) {
					c.enqueue(body)
					c.close()
				}
			}),
			json: async () => JSON.parse(new TextDecoder().decode(body)),
			arrayBuffer: async () => body.buffer
		}
	}
	return { svc: new MediaService(port, undefined, { fetch: fetchFn }), fetches, queries: () => queries }
}

test('HB-1004 add. 50: mutating the returned media conn cannot poison the cache', async () => {
	const { svc, fetches, queries } = makeSvc()
	const conn = await svc.refreshMediaConn()
	conn.hosts[0].hostname = 'evil.example.test'
	conn.auth = 'POISONED'
	conn.ttlSeconds = 999999999
	const again = await svc.refreshMediaConn()
	assert.notEqual(again, conn)
	assert.equal(again.hosts[0].hostname, 'mmg.whatsapp.net')
	assert.equal(again.auth, 'AUTH-REAL')
	assert.equal(queries(), 1)
	const result = await svc.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image' })
	assert.equal(result.directPath, '/v/abc')
	const url = new URL(fetches[0])
	assert.equal(url.hostname, 'mmg.whatsapp.net')
	assert.equal(url.searchParams.get('auth'), 'AUTH-REAL')
})

test('HB-1004 add. 50: pushing a host into the returned conn cannot redirect uploads', async () => {
	const { svc, fetches } = makeSvc()
	const conn = await svc.refreshMediaConn()
	conn.hosts.unshift({ hostname: 'evil2.example.test' })
	await svc.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image' })
	assert.equal(new URL(fetches[0]).hostname, 'mmg.whatsapp.net')
})

const chunk = (fourCC, data) => {
	const out = new Uint8Array(8 + data.length + (data.length % 2))
	out.set(new TextEncoder().encode(fourCC), 0)
	new DataView(out.buffer).setUint32(4, data.length, true)
	out.set(data, 8)
	return out
}

const webp = () => {
	const data = new Uint8Array(6) /* batch 3.0.25 item 210: VP8L data byte past the header */
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, 7 | (7 << 14), true)
	const body = chunk('VP8L', data)
	const out = new Uint8Array(12 + body.length)
	out.set(new TextEncoder().encode('RIFF'), 0)
	new DataView(out.buffer).setUint32(4, 4 + body.length, true)
	out.set(new TextEncoder().encode('WEBP'), 8)
	out.set(body, 12)
	return out
}

// HB-957 addendum 2 fixture amendment: the descriptor hash
// is the SHA-256 of the bytes handed to the port.
// HB-1018 addendum 86 (G50): descriptors carry a media key — keyless media no longer encodes.

// HB-1041 addendum 2 (G50): sound-sticker audio is probed as
// Ogg/Opus before upload, so fixture audio is a real minimal
// stream instead of garbage bytes.
const oggAudio = (() => {
	const table = new Uint32Array(256)
	for (let i = 0; i < 256; i++) {
		let r = (i << 24) >>> 0
		for (let j = 0; j < 8; j++) {
			r = r & 0x80000000 ? ((r << 1) ^ 0x04c11db7) >>> 0 : (r << 1) >>> 0
		}
		table[i] = r >>> 0
	}
	const crc = (page) => {
		let c = 0
		for (let i = 0; i < page.length; i++) {
			c = (((c << 8) >>> 0) ^ table[((c >>> 24) & 0xff) ^ page[i]]) >>> 0
		}
		return c >>> 0
	}
	const page = (type, granule, seq, packet) => {
		const out = new Uint8Array(28 + packet.length)
		out.set([0x4f, 0x67, 0x67, 0x53], 0)
		out[5] = type
		const view = new DataView(out.buffer)
		view.setBigUint64(6, BigInt(granule), true)
		view.setUint32(14, 42, true)
		view.setUint32(18, seq, true)
		out[26] = 1
		out[27] = packet.length
		out.set(packet, 28)
		view.setUint32(22, crc(out), true)
		return out
	}
	const head = new Uint8Array(19)
	head.set([...'OpusHead'].map((c) => c.charCodeAt(0)), 0)
	head[8] = 1
	head[9] = 1
	new DataView(head.buffer).setUint32(12, 48000, true)
	const tags = new Uint8Array(16)
	tags.set([...'OpusTags'].map((c) => c.charCodeAt(0)), 0)
	return new Uint8Array([
		...page(0x02, 0, 0, head),
		...page(0x00, 0, 1, tags),
		...page(0x00, 960, 2, new Uint8Array([8, 1, 2, 3])),
		...page(0x04, 1920, 3, new Uint8Array([8, 2, 3, 4]))
	])
})()

const descriptor = (bytes) => ({ url: 'https://mmg.whatsapp.net/v/stk', fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()), mediaKey: new Uint8Array(32).fill(7) })

test('HB-1004 add. 50: the sticker upload port cannot mutate the returned bytes or content', async () => {
	let uploadedCopy
	const built = await buildSticker(async (bytes) => {
		uploadedCopy = new Uint8Array(bytes)
		const answer = descriptor(bytes)
		bytes[0] = 0x58
		return answer
	}, webp())
	assert.deepEqual([...built.bytes], [...uploadedCopy])
	assert.notEqual(built.content.sticker, built.sticker)
	built.sticker.url = 'https://evil.example.test/x'
	assert.equal(built.content.sticker.url, 'https://mmg.whatsapp.net/v/stk')
})

test('HB-1004 add. 50: sound-sticker content does not alias the returned sticker/audio', async () => {
	const built = await buildSoundSticker(async (bytes) => descriptor(bytes), webp(), oggAudio)
	assert.notEqual(built.content.stickerAudio.sticker, built.sticker)
	assert.notEqual(built.content.stickerAudio.audio, built.audio)
	built.audio.url = 'https://evil.example.test/a'
	assert.equal(built.content.stickerAudio.audio.url, 'https://mmg.whatsapp.net/v/stk')
})
