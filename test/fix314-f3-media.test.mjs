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
	const data = new Uint8Array(5)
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

const descriptor = () => ({ url: 'https://mmg.whatsapp.net/v/stk', fileSha256: new Uint8Array(32).fill(7) })

test('HB-1004 add. 50: the sticker upload port cannot mutate the returned bytes or content', async () => {
	let uploadedCopy
	const built = await buildSticker(async (bytes) => {
		uploadedCopy = new Uint8Array(bytes)
		bytes[0] = 0x58
		return descriptor()
	}, webp())
	assert.deepEqual([...built.bytes], [...uploadedCopy])
	assert.notEqual(built.content.sticker, built.sticker)
	built.sticker.url = 'https://evil.example.test/x'
	assert.equal(built.content.sticker.url, 'https://mmg.whatsapp.net/v/stk')
})

test('HB-1004 add. 50: sound-sticker content does not alias the returned sticker/audio', async () => {
	const built = await buildSoundSticker(async () => descriptor(), webp(), new Uint8Array([1, 2, 3, 4]))
	assert.notEqual(built.content.stickerAudio.sticker, built.sticker)
	assert.notEqual(built.content.stickerAudio.audio, built.audio)
	built.audio.url = 'https://evil.example.test/a'
	assert.equal(built.content.stickerAudio.audio.url, 'https://mmg.whatsapp.net/v/stk')
})
