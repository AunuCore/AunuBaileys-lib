// fix1674 (HB-878 addendum 34): the upload-response judgement
// and the descriptor guards still judged direct_path by the
// plain predicate — a solo query direct_path was terminal
// after the blob had already stored, a query pair lost its
// auth query to a pathname-only derivation, and descriptor
// guards refused the server-issued locator the upload itself
// returned. All of them now judge the normalised
// server-issued form and derivations keep the search.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { MediaService, computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { buildSticker } from '../dist/esm/services/sticker.js'

const BARE = '/v/t62.7118-24/12345678_n.enc'
const PLAIN_Q = '/v/t62.7118-24/12345678_n.enc?ccb=11-4&oh=xyz123&oe=65F0A1B2'
const B64_Q = '/v/t62.7118-24/12345678_n.enc?ccb=11-4&oh=Ab3+/xY9==&oe=65F0A1B2'
const FULL_URL = `https://mmg.whatsapp.net${B64_Q}`

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

class FakePort {
	async query() {
		return node('iq', { type: 'result' }, [node('media_conn', { auth: 'auth-token', ttl: '3600' }, [node('host', { hostname: 'mmg.whatsapp.net' })])])
	}
	onNode() {
		return () => {}
	}
	state() {
		return 'registered'
	}
	creds() {
		return { me: { id: '628111@s.whatsapp.net' }, registrationId: 42 }
	}
}

const uploadWithPayload = async (payload) => {
	const body = new TextEncoder().encode(JSON.stringify(payload))
	const fetchFn = async () => ({
		ok: true,
		status: 200,
		arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)
	})
	const media = new MediaService(new FakePort(), undefined, { fetch: fetchFn, timeoutMs: 5000 })
	return media.uploadMedia(new Uint8Array([9, 8, 7, 6]), { mediaType: 'image' })
}

test('fix1674: a solo base64-query direct_path resolves instead of orphaning the stored blob', async () => {
	const result = await uploadWithPayload({ direct_path: B64_Q })
	assert.equal(result.directPath, B64_Q)
	assert.equal(result.url, FULL_URL)
})

test('fix1674: a solo plain-query direct_path resolves', async () => {
	const result = await uploadWithPayload({ direct_path: PLAIN_Q })
	assert.equal(result.directPath, PLAIN_Q)
})

test('fix1674: a query pair stays coherent — the auth query is not stripped', async () => {
	const result = await uploadWithPayload({ direct_path: B64_Q, url: FULL_URL })
	assert.equal(result.directPath, B64_Q)
	assert.equal(result.url, FULL_URL)
})

test('fix1674: a url-only answer derives a directPath keeping its search', async () => {
	const result = await uploadWithPayload({ url: FULL_URL })
	assert.equal(result.directPath, B64_Q)
	assert.equal(result.url, FULL_URL)
})

const chunkBytes = (tag, data) => {
	const out = new Uint8Array(8 + data.length + (data.length % 2))
	out.set([...tag].map((c) => c.charCodeAt(0)), 0)
	new DataView(out.buffer).setUint32(4, data.length, true)
	out.set(data, 8)
	return out
}
const webp = () => {
	const bits = 511 | (511 << 14)
	const data = new Uint8Array(6)
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, bits, true)
	const chunk = chunkBytes('VP8L', data)
	const out = new Uint8Array(12 + chunk.length)
	out.set([0x52, 0x49, 0x46, 0x46], 0)
	new DataView(out.buffer).setUint32(4, 4 + chunk.length, true)
	out.set([0x57, 0x45, 0x42, 0x50], 8)
	out.set(chunk, 12)
	return out
}
const stickerPort = (directPath, url) => async (bytes) => {
	const mediaKey = new Uint8Array(32).fill(5)
	return {
		url,
		directPath,
		mediaKey,
		fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()),
		fileEncSha256: computeMediaEncSha256(mediaKey, 'sticker', bytes)
	}
}

test('fix1674: the sticker descriptor guard accepts a server-issued directPath', async () => {
	const built = await buildSticker(stickerPort(B64_Q, FULL_URL), webp())
	assert.equal(built.sticker.directPath, B64_Q)
})

test('fix1674: the sticker descriptor guard still accepts a bare directPath', async () => {
	const built = await buildSticker(stickerPort(BARE, `https://mmg.whatsapp.net${BARE}`), webp())
	assert.equal(built.sticker.directPath, BARE)
})
