// fix325-h-media-upload-placeholder.test.mjs — batch
// 3.0.25 item 211 (HB-796 addendum 2): the download
// failover folded the placeholder host a.whatsapp.net
// to the default media host, but the upload host list
// did not — an upload against a placeholder-only
// media_conn POSTed to a host that does not resolve.
// Trials fail without the fix; the control pins
// advertised hosts riding unchanged.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MediaService } from '../dist/esm/services/media.js'

const mediaConnResult = (hosts) => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'media_conn', attrs: { auth: 'AUTH1', ttl: '3600' }, content: hosts.map((hostname) => ({ tag: 'host', attrs: { hostname } })) }]
})

const uploadResp = () => {
	const body = new TextEncoder().encode(
		JSON.stringify({ direct_path: '/mms/image/abc', url: 'https://mmg.whatsapp.net/mms/image/abc' })
	)
	return {
		ok: true,
		status: 200,
		json: async () => JSON.parse(new TextDecoder().decode(body)),
		arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
		body: null,
		headers: { get: (n) => (n === 'content-length' ? String(body.length) : null) }
	}
}

test('item 211: an upload against a placeholder-only media_conn uses the default host', async () => {
	const fetched = []
	const svc = new MediaService({ query: async () => mediaConnResult(['a.whatsapp.net']) }, undefined, {
		fetch: async (url) => {
			fetched.push(url)
			return uploadResp()
		},
		timeoutMs: 5000
	})
	const uploaded = await svc.uploadMedia(new TextEncoder().encode('hello'), { mediaType: 'image' })
	assert.equal(uploaded.directPath, '/mms/image/abc')
	assert.ok(fetched.length >= 1)
	assert.ok(fetched.every((url) => url.startsWith('https://mmg.whatsapp.net/')), `fetched ${fetched}`)
	svc.dispose()
})

test('item 211 control: an advertised upload host rides unchanged', async () => {
	const fetched = []
	const svc = new MediaService({ query: async () => mediaConnResult(['mmg2.whatsapp.net']) }, undefined, {
		fetch: async (url) => {
			fetched.push(url)
			return uploadResp()
		},
		timeoutMs: 5000
	})
	await svc.uploadMedia(new TextEncoder().encode('hello'), { mediaType: 'image' })
	assert.ok(fetched.every((url) => url.startsWith('https://mmg2.whatsapp.net/')), `fetched ${fetched}`)
	svc.dispose()
})
