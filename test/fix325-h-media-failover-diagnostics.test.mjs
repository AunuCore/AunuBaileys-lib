// fix325-h-media-failover-diagnostics.test.mjs —
// batch 3.0.25 item 11 (HB-1061): when every failover
// host failed, the final error named only the last
// host's verdict — the earlier hosts' reasons (a 403
// here, a timeout there) were lost, so an operator
// could not tell a dead host from a refusing one.
// The final error now aggregates one summary per
// tried host. Trials fail without the fix; controls
// pin single-host and success paths.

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

const errorResp = (status) => ({
	ok: false,
	status,
	json: async () => ({}),
	arrayBuffer: async () => new ArrayBuffer(0),
	body: null,
	headers: { get: () => null }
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

test('item 11: the final download error aggregates every host failure', async () => {
	const blob = new Uint8Array([1, 2, 3, 4])
	const svc = new MediaService(
		{ query: async () => mediaConnResult(['mmg.whatsapp.net', 'mmg2.whatsapp.net']) },
		undefined,
		{
			fetch: async (url) => (url.includes('mmg2.whatsapp.net') ? errorResp(503) : errorResp(403)),
			timeoutMs: 5000
		}
	)
	const err = await svc.downloadMedia(plainReq(blob, { directPath: '/v/f1' })).then(
		() => undefined,
		(e) => e
	)
	assert.ok(err instanceof KernelError, `expected KernelError, got ${err}`)
	assert.equal(err.code, 'service/download-failed')
	const failures = err.context?.failures
	assert.ok(Array.isArray(failures), `failures missing from context: ${JSON.stringify(err.context)}`)
	assert.equal(failures.length, 2)
	assert.deepEqual(
		failures.map((f) => f.host),
		['mmg.whatsapp.net', 'mmg2.whatsapp.net']
	)
	assert.equal(failures[0].status, 403)
	assert.equal(failures[1].status, 503)
	assert.ok(failures.every((f) => typeof f.code === 'string' && f.code.length > 0))
	svc.dispose()
})

test('item 11: the final upload error aggregates every host failure', async () => {
	const svc = new MediaService(
		{ query: async () => mediaConnResult(['mmg.whatsapp.net', 'mmg2.whatsapp.net']) },
		undefined,
		{
			fetch: async (url) => (url.includes('mmg2.whatsapp.net') ? errorResp(500) : errorResp(403)),
			timeoutMs: 5000
		}
	)
	const err = await svc.uploadMedia(new Uint8Array([9, 8, 7]), { mediaType: 'image' }).then(
		() => undefined,
		(e) => e
	)
	assert.ok(err instanceof KernelError, `expected KernelError, got ${err}`)
	const failures = err.context?.failures
	assert.ok(Array.isArray(failures), `failures missing from context: ${JSON.stringify(err.context)}`)
	assert.equal(failures.length, 2)
	assert.deepEqual(
		failures.map((f) => f.host),
		['mmg.whatsapp.net', 'mmg2.whatsapp.net']
	)
	svc.dispose()
})

test('item 11 control: a first-host success carries no failure aggregate', async () => {
	const blob = new Uint8Array([5, 6, 7, 8])
	const svc = new MediaService({ query: async () => mediaConnResult(['mmg.whatsapp.net']) }, undefined, {
		fetch: async () => blobResp(blob),
		timeoutMs: 5000
	})
	const out = await svc.downloadMedia(plainReq(blob, { directPath: '/v/f2' }))
	assert.deepEqual(out, blob)
	svc.dispose()
})
