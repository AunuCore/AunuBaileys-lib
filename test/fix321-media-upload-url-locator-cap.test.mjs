// fix321-media-upload-url-locator-cap.test.mjs — batch 3.0.21
// item 13 (HB-878 addendum 22): the 8192 locator cap was not
// applied to the upload response url or to a fetch landing
// response.url — a 900k upload url was stored and returned
// whole (the proto encoder then refused it far from the
// cause), and a 100k landing url on the same host was
// accepted unchecked. Trials fail without the fix.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { MAX_MEDIA_LOCATOR_LENGTH, MediaService } from '../dist/esm/services/media.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const sha = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())

const mediaConnResult = (hosts) => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'media_conn', attrs: { auth: 'AUTH1', ttl: '3600' }, content: hosts.map((hostname) => ({ tag: 'host', attrs: { hostname } })) }]
})

const mkMedia = (fetchFn, hosts = ['mmg.whatsapp.net']) => {
	const port = { query: async () => mediaConnResult(hosts) }
	return new MediaService(port, undefined, { fetch: fetchFn, timeoutMs: 5000 })
}

const respOf = (blob, extra = {}) => ({
	ok: true,
	status: 200,
	json: async () => ({}),
	arrayBuffer: async () => blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength),
	body: null,
	headers: { get: (n) => (n === 'content-length' ? String(blob.length) : null) },
	...extra
})

const jsonResp = (object, extra = {}) => respOf(new TextEncoder().encode(JSON.stringify(object)), extra)

const plainReq = (blob, url) => {
	const h = sha(blob)
	return { url, mediaType: 'image', fileSha256: h, fileEncSha256: h }
}

// ---- upload response url -----------------------------------------------------

test('item 13: an upload response url past the locator cap is dropped, never returned whole', async () => {
	// Batch 3.0.27 (HB-878 add.27): the over-cap url is dropped and
	// rebuilt from host + directPath; with no valid companion the
	// answer stays an invalid response.
	const longUrl = `https://mmg.whatsapp.net/mms/image/abc?oh=${'x'.repeat(9000)}`
	assert.ok(longUrl.length > MAX_MEDIA_LOCATOR_LENGTH)
	const svc = mkMedia(async () => jsonResp({ direct_path: '/mms/image/abc', url: longUrl }))
	const result = await svc.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image' })
	assert.equal(result.url, 'https://mmg.whatsapp.net/mms/image/abc')
	assert.equal(result.directPath, '/mms/image/abc')
	const orphan = mkMedia(async () => jsonResp({ url: longUrl }))
	await assert.rejects(() => orphan.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image' }), hasCode('service/invalid-response'))
})

test('item 13 controls: upload urls at and under the cap are returned whole', async () => {
	const atCap = `https://mmg.whatsapp.net/mms/image/abc?oh=${'x'.repeat(MAX_MEDIA_LOCATOR_LENGTH - 'https://mmg.whatsapp.net/mms/image/abc?oh='.length)}`
	assert.equal(atCap.length, MAX_MEDIA_LOCATOR_LENGTH)
	const svc = mkMedia(async () => jsonResp({ direct_path: '/mms/image/abc', url: atCap }))
	const result = await svc.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image' })
	assert.equal(result.url, atCap)
	assert.equal(result.directPath, '/mms/image/abc')

	const svc2 = mkMedia(async () => jsonResp({ direct_path: '/mms/image/abc', url: 'https://mmg.whatsapp.net/mms/image/abc?oh=short' }))
	const result2 = await svc2.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image' })
	assert.equal(result2.url, 'https://mmg.whatsapp.net/mms/image/abc?oh=short')
})

test('item 13: a direct_path-only answer whose built url passes the cap is refused', async () => {
	// directPath itself is at its own cap, but host + path passes the locator cap.
	const directPath = `/v/${'a'.repeat(MAX_MEDIA_LOCATOR_LENGTH - 3)}`
	assert.equal(directPath.length, MAX_MEDIA_LOCATOR_LENGTH)
	const svc = mkMedia(async () => jsonResp({ direct_path: directPath }))
	await assert.rejects(() => svc.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image' }), hasCode('service/invalid-response'))

	// Control: a built url exactly at the cap succeeds.
	const fitting = `/v/${'a'.repeat(MAX_MEDIA_LOCATOR_LENGTH - 'https://mmg.whatsapp.net'.length - 3)}`
	const svc2 = mkMedia(async () => jsonResp({ direct_path: fitting }))
	const result = await svc2.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image' })
	assert.equal(result.url.length, MAX_MEDIA_LOCATOR_LENGTH)
})

// ---- landing response.url ----------------------------------------------------

test('item 13: a landing response.url past the locator cap refuses the download', async () => {
	const blob = new Uint8Array([10, 20, 30, 40])
	const landing = `https://mmg.whatsapp.net/v/b1?oh=${'x'.repeat(100000)}`
	const svc = mkMedia(async () => respOf(blob, { url: landing }))
	await assert.rejects(() => svc.downloadMedia(plainReq(blob, 'https://mmg.whatsapp.net/v/b1')), hasCode('service/download-failed'))
})

test('item 13 controls: landing urls at and under the cap download normally', async () => {
	const blob = new Uint8Array([10, 20, 30, 40])
	const atCap = `https://mmg.whatsapp.net/v/b1?oh=${'x'.repeat(MAX_MEDIA_LOCATOR_LENGTH - 'https://mmg.whatsapp.net/v/b1?oh='.length)}`
	assert.equal(atCap.length, MAX_MEDIA_LOCATOR_LENGTH)
	const svc = mkMedia(async () => respOf(blob, { url: atCap }))
	assert.deepEqual(await svc.downloadMedia(plainReq(blob, 'https://mmg.whatsapp.net/v/b1')), blob)

	const svc2 = mkMedia(async () => respOf(blob, { url: 'https://mmg.whatsapp.net/v/b1' }))
	assert.deepEqual(await svc2.downloadMedia(plainReq(blob, 'https://mmg.whatsapp.net/v/b1')), blob)
})
