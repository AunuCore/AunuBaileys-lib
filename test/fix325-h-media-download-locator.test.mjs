// fix325-h-media-download-locator.test.mjs — batch
// 3.0.25 item 77 (HB-1042 addendum 9): a download
// request carrying an unusable directPath beside a
// valid url was refused outright — the locator
// selection trusted the directPath's presence, not
// its usability, and never fell back to the url the
// same request carried. Trials fail without the
// fix; controls pin the no-url refusal and the
// directPath happy path.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { MediaService } from '../dist/esm/services/media.js'

const sha = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())

const mediaConnResult = (hosts) => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'media_conn', attrs: { auth: 'AUTH1', ttl: '3600' }, content: hosts.map((hostname) => ({ tag: 'host', attrs: { hostname } })) }]
})

const blobResp = (blob) => ({
	ok: true,
	status: 200,
	json: async () => ({}),
	arrayBuffer: async () => blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength),
	body: null,
	headers: { get: (n) => (n === 'content-length' ? String(blob.length) : null) }
})

const plainReq = (blob, extra = {}) => {
	const h = sha(blob)
	return { mediaType: 'image', fileSha256: h, fileEncSha256: h, ...extra }
}

test('item 77: an unusable directPath falls back to the request url', async () => {
	const blob = new Uint8Array([1, 2, 3, 4])
	const fetched = []
	const svc = new MediaService({ query: async () => mediaConnResult(['mmg.whatsapp.net']) }, undefined, {
		fetch: async (url) => {
			fetched.push(url)
			return blobResp(blob)
		},
		timeoutMs: 5000
	})
	const out = await svc.downloadMedia(
		plainReq(blob, { directPath: 'not a path', url: 'https://mmg.whatsapp.net/v/u1' })
	)
	assert.deepEqual(out, blob)
	assert.deepEqual(fetched, ['https://mmg.whatsapp.net/v/u1'])
	svc.dispose()
})

test('item 77 control: an unusable directPath without a url stays refused', async () => {
	const blob = new Uint8Array([1, 2, 3, 4])
	const svc = new MediaService({ query: async () => mediaConnResult(['mmg.whatsapp.net']) }, undefined, {
		fetch: async () => blobResp(blob),
		timeoutMs: 5000
	})
	await assert.rejects(
		svc.downloadMedia(plainReq(blob, { directPath: 'not a path' })),
		(err) => err instanceof KernelError && err.code === 'service/invalid-request'
	)
	svc.dispose()
})

test('item 77 control: a usable directPath still wins over the url', async () => {
	const blob = new Uint8Array([5, 6, 7, 8])
	const fetched = []
	const svc = new MediaService({ query: async () => mediaConnResult(['mmg.whatsapp.net']) }, undefined, {
		fetch: async (url) => {
			fetched.push(url)
			return blobResp(blob)
		},
		timeoutMs: 5000
	})
	const out = await svc.downloadMedia(
		plainReq(blob, { directPath: '/v/u2', url: 'https://mmg.whatsapp.net/v/other' })
	)
	assert.deepEqual(out, blob)
	assert.ok(fetched.every((url) => url.includes('/v/u2')), `fetched ${fetched}`)
	svc.dispose()
})
