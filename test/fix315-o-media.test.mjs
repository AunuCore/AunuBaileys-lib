// fix315-o-media.test.mjs — 3.0.15 regression tests (heartbeat
// run-2565, media focus):
// - HB-1021: whitespace-only media locator/auth/descriptor values
//   passed every guard — directPath '/   ' fetched verbatim and
//   embedded into protos, a whitespace media_conn auth rode the
//   upload url, and sticker/sound-sticker descriptors accepted a
//   whitespace url/directPath.
// - HB-1018 add. 3: sendSticker/sendSoundSticker accepted a
//   whitespace-only target JID and delivered to the ghost peer.
// Fully offline: fake ports + fake fetches only.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { MediaService, isValidMediaDirectPath } from '../dist/esm/services/media.js'
import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { inspectMediaDownload } from '../dist/esm/services/media-inspect.js'
import { buildSoundSticker, sendSoundSticker } from '../dist/esm/services/sound-sticker.js'
import { buildSticker, sendSticker } from '../dist/esm/services/sticker.js'

const blob = new TextEncoder().encode('hello-media')
const sha = new Uint8Array(createHash('sha256').update(blob).digest())
const node = (tag, attrs = {}, content) => (content === undefined ? { tag, attrs } : { tag, attrs, content })
const jsonResp = (obj) => {
	const bytes = new TextEncoder().encode(JSON.stringify(obj))
	return {
		ok: true,
		status: 200,
		json: async () => obj,
		arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
	}
}
const blobResp = () => ({
	ok: true,
	status: 200,
	json: async () => ({}),
	arrayBuffer: async () => blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength)
})
const makeSvc = (fetchFn, auth = 'tok') => {
	const port = {
		query: async () =>
			node('iq', { type: 'result' }, [node('media_conn', { auth, ttl: '60' }, [node('host', { hostname: 'mmg.whatsapp.net' })])]),
		onNode: () => () => {},
		sendNode: () => {}
	}
	return new MediaService(port, undefined, { fetch: fetchFn })
}
const hasCode = (code) => (err) => err?.code === code

const chunk = (cc, data) => {
	const out = new Uint8Array(8 + data.length + (data.length % 2))
	for (let i = 0; i < 4; i++) {
		out[i] = cc.charCodeAt(i)
	}
	new DataView(out.buffer).setUint32(4, data.length, true)
	out.set(data, 8)
	return out
}
const vp8l = () => {
	const data = new Uint8Array(6) /* batch 3.0.25 item 210: VP8L data byte past the header */
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, 7 | (7 << 14), true)
	const body = chunk('VP8L', data)
	const out = new Uint8Array(12 + body.length)
	out.set([0x52, 0x49, 0x46, 0x46])
	new DataView(out.buffer).setUint32(4, 4 + body.length, true)
	out.set([0x57, 0x45, 0x42, 0x50], 8)
	out.set(body, 12)
	return out
}
// HB-957 addendum 2 fixture amendment: the descriptor hash
// is the SHA-256 of the bytes handed to the port.
const descriptor = (url, directPath) => async (bytes) => ({
	url,
	directPath,
	fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()),
// Batch 3.0.25 amendment (item 76): the enc hash is the
// one this mediaKey produces over the uploaded bytes.
	fileEncSha256: computeMediaEncSha256(new Uint8Array(32), 'sticker', bytes),
	mediaKey: new Uint8Array(32)
})

test('HB-1021: whitespace-only directPath is refused before any fetch', async () => {
	assert.equal(isValidMediaDirectPath('/   '), false)
	assert.equal(isValidMediaDirectPath('/v/abc'), true)
	const seen = []
	const svc = makeSvc(async (url) => {
		seen.push(url)
		return blobResp()
	})
	await assert.rejects(
		svc.downloadMedia({ directPath: '/   ', fileSha256: sha, fileEncSha256: sha, mediaType: 'image' }),
		hasCode('service/invalid-request')
	)
	assert.deepEqual(seen, [])
	const inspected = inspectMediaDownload({ imageMessage: { directPath: '/   ', mediaKey: new Uint8Array(32) } })
	assert.notEqual(inspected.status, 'ready')
	const out = await svc.downloadMedia({ directPath: '/v/abc', fileSha256: sha, fileEncSha256: sha, mediaType: 'image' })
	assert.equal(out.length, blob.length)
})

test('HB-1021: whitespace direct_path in the upload response is malformed', async () => {
	const svc = makeSvc(async () => jsonResp({ direct_path: '/   ' }))
	await assert.rejects(svc.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image' }), hasCode('service/invalid-response'))
	const ok = makeSvc(async () => jsonResp({ direct_path: '/v/abc' }))
	const result = await ok.uploadMedia(new Uint8Array([1]), { mediaType: 'image' })
	assert.equal(result.url, 'https://mmg.whatsapp.net/v/abc')
})

test('HB-1021: whitespace-only media_conn auth is an absent auth', async () => {
	const seen = []
	const svc = makeSvc(async (url) => {
		seen.push(url)
		return jsonResp({ direct_path: '/v/abc' })
	}, '   ')
	await assert.rejects(svc.refreshMediaConn(false), hasCode('service/invalid-response'))
	assert.deepEqual(seen, [])
})

test('HB-1021: sticker descriptor whitespace url/directPath is refused', async () => {
	await assert.rejects(buildSticker(descriptor('   ', '/v/abc'), vp8l()), hasCode('service/invalid-request'))
	await assert.rejects(
		buildSticker(descriptor('https://mmg.whatsapp.net/v/abc', '/   '), vp8l()),
		hasCode('service/invalid-request')
	)
	const ok = await buildSticker(descriptor('https://mmg.whatsapp.net/v/abc', '/v/abc'), vp8l())
	assert.equal(ok.sticker.url, 'https://mmg.whatsapp.net/v/abc')
})

test('HB-1021: sound-sticker descriptor whitespace url/directPath is refused', async () => {
	await assert.rejects(
		buildSoundSticker(descriptor(' \t', '/v/abc'), vp8l(), new Uint8Array([1, 2, 3])),
		hasCode('service/invalid-request')
	)
	await assert.rejects(
		buildSoundSticker(descriptor('https://mmg.whatsapp.net/v/abc', '/   '), vp8l(), new Uint8Array([1, 2, 3])),
		hasCode('service/invalid-request')
	)
})

test('HB-1018 add. 3: whitespace-only sticker target JID never sends', async () => {
	const sent = []
	const sender = { send: async (jid) => { sent.push(jid) } } // fix1995: void ack; push() number is a refused primitive ack
	await assert.rejects(
		sendSticker(sender, ' ', vp8l(), descriptor('https://mmg.whatsapp.net/v/abc', '/v/abc')),
		hasCode('service/invalid-request')
	)
	await assert.rejects(
		sendSoundSticker(sender, ' \n', vp8l(), new Uint8Array([1]), descriptor('https://mmg.whatsapp.net/v/abc', '/v/abc')),
		hasCode('service/invalid-request')
	)
	assert.deepEqual(sent, [])
	await sendSticker(sender, '6281281@s.whatsapp.net', vp8l(), descriptor('https://mmg.whatsapp.net/v/abc', '/v/abc'))
	assert.deepEqual(sent, ['6281281@s.whatsapp.net'])
})
