// fix325-h-media-redirect.test.mjs — batch 3.0.25
// item 6 (HB-878 addendum 5): a redirect to a
// host-configured custom upload host was refused —
// customUploadHosts joined the upload allowlist but
// not the redirect allowlist, so a media_conn host
// redirecting to the operator's own CDN host failed
// the download. Trials fail without the fix; the
// control pins refusal of unconfigured hosts.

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

const redirectResp = (location) => ({
	ok: false,
	status: 302,
	json: async () => ({}),
	arrayBuffer: async () => new ArrayBuffer(0),
	body: null,
	headers: { get: (n) => (n === 'location' ? location : null) }
})

const plainReq = (blob, extra = {}) => {
	const h = sha(blob)
	return { mediaType: 'image', fileSha256: h, fileEncSha256: h, ...extra }
}

test('item 6: a redirect to a configured custom host is followed', async () => {
	const blob = new Uint8Array([1, 2, 3, 4])
	const fetched = []
	const svc = new MediaService({ query: async () => mediaConnResult(['mmg.whatsapp.net']) }, undefined, {
		fetch: async (url) => {
			fetched.push(url)
			if (url.includes('cdn.example.com')) {
				return blobResp(blob)
			}

			return redirectResp('https://cdn.example.com/blob/1')
		},
		timeoutMs: 5000,
		customUploadHosts: ['cdn.example.com']
	})
	const out = await svc.downloadMedia(plainReq(blob, { directPath: '/v/r1' }))
	assert.deepEqual(out, blob)
	assert.ok(fetched.some((url) => url.startsWith('https://cdn.example.com/')), `fetched ${fetched}`)
	svc.dispose()
})

test('item 6 control: a redirect to an unconfigured host stays refused', async () => {
	const blob = new Uint8Array([1, 2, 3, 4])
	const svc = new MediaService({ query: async () => mediaConnResult(['mmg.whatsapp.net']) }, undefined, {
		fetch: async () => redirectResp('https://evil.example.net/blob/1'),
		timeoutMs: 5000,
		customUploadHosts: ['cdn.example.com']
	})
	await assert.rejects(
		svc.downloadMedia(plainReq(blob, { directPath: '/v/r2' })),
		(err) => err instanceof KernelError
	)
	svc.dispose()
})
