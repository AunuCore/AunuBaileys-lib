// fix325-h-download-range-guards.test.mjs — batch
// 3.0.25 items 272, 273, 274 (HB-877 addenda 17 +
// 18, HB-676 addendum 135): a 200 carrying a segment
// Content-Range was accepted as a whole body and
// died on the terminal MAC verdict; a restart-200
// serving a different blob was never compared
// against the held prefix; falsy non-binary stream
// chunks were skipped by truthiness. All three are
// host misreports and now take the failover-able
// download-failed verdict. Trials fail without the
// fixes; controls pin honest replies.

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

const blobResp = (blob, extraHeaders = {}) => ({
	ok: true,
	status: 200,
	json: async () => ({}),
	arrayBuffer: async () => blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength),
	body: null,
	headers: {
		get: (n) => {
			if (n === 'content-length') {
				return String(blob.length)
			}

			return extraHeaders[n] ?? null
		}
	}
})

const streamResp = (chunks, { failAfter = false } = {}) => {
	let index = 0
	const reader = {
		read: async () => {
			if (index < chunks.length) {
				const value = chunks[index]
				index += 1
				return { done: false, value }
			}

			if (failAfter) {
				throw new Error('stream reset')
			}

			return { done: true, value: undefined }
		},
		cancel: async () => {}
	}
	return {
		ok: true,
		status: 200,
		json: async () => ({}),
		arrayBuffer: async () => new ArrayBuffer(0),
		body: { getReader: () => reader },
		headers: { get: () => null }
	}
}

const plainReq = (blob, extra = {}) => {
	const h = sha(blob)
	return { mediaType: 'image', fileSha256: h, fileEncSha256: h, ...extra }
}

const blob74 = () => Uint8Array.from({ length: 74 }, (_, i) => (i * 7 + 3) % 251)

// ---- item 272: 200 with a segment Content-Range ---------------------------------------------------------------------

test('item 272: a 200 segment reply fails over instead of dying on the blob verdict', async () => {
	const blob = blob74()
	const fetchedHosts = []
	const svc = new MediaService(
		{ query: async () => mediaConnResult(['mmg.whatsapp.net', 'mmg2.whatsapp.net']) },
		undefined,
		{
			fetch: async (url) => {
				fetchedHosts.push(new URL(url).hostname)
				if (url.includes('mmg2.whatsapp.net')) {
					return blobResp(blob)
				}

				return blobResp(blob.subarray(30, 74), { 'content-range': 'bytes 30-73/74' })
			},
			timeoutMs: 5000
		}
	)
	const out = await svc.downloadMedia(plainReq(blob, { directPath: '/v/g1' }))
	assert.deepEqual(out, blob)
	assert.deepEqual(fetchedHosts, ['mmg.whatsapp.net', 'mmg2.whatsapp.net'])
	svc.dispose()
})

test('item 272: a 200 whose range total contradicts its body fails over', async () => {
	const blob = blob74()
	const fetchedHosts = []
	const svc = new MediaService(
		{ query: async () => mediaConnResult(['mmg.whatsapp.net', 'mmg2.whatsapp.net']) },
		undefined,
		{
			fetch: async (url) => {
				fetchedHosts.push(new URL(url).hostname)
				if (url.includes('mmg2.whatsapp.net')) {
					return blobResp(blob)
				}

				return blobResp(blob.subarray(0, 44), { 'content-range': 'bytes 0-43/74' })
			},
			timeoutMs: 5000
		}
	)
	const out = await svc.downloadMedia(plainReq(blob, { directPath: '/v/g2' }))
	assert.deepEqual(out, blob)
	assert.deepEqual(fetchedHosts, ['mmg.whatsapp.net', 'mmg2.whatsapp.net'])
	svc.dispose()
})

test('item 272 control: a 200 whose range agrees with its body still serves', async () => {
	const blob = blob74()
	const svc = new MediaService({ query: async () => mediaConnResult(['mmg.whatsapp.net']) }, undefined, {
		fetch: async () => blobResp(blob, { 'content-range': 'bytes 0-73/74' }),
		timeoutMs: 5000
	})
	const out = await svc.downloadMedia(plainReq(blob, { directPath: '/v/g3' }))
	assert.deepEqual(out, blob)
	svc.dispose()
})

// ---- item 273: restart prefix consistency ------------------------------------------------------------------------------

test('item 273: a restart serving a different blob fails over', async () => {
	const blob = blob74()
	const other = Uint8Array.from({ length: 74 }, (_, i) => (i * 11 + 5) % 241)
	const fetchedHosts = []
	const svc = new MediaService(
		{ query: async () => mediaConnResult(['mmg.whatsapp.net', 'mmg2.whatsapp.net']) },
		undefined,
		{
			fetch: async (url, init) => {
				fetchedHosts.push(new URL(url).hostname)
				if (url.includes('mmg2.whatsapp.net')) {
					return blobResp(blob)
				}

				const range = init?.headers?.Range ?? null
				if (range === null) {
					return streamResp([blob.subarray(0, 30)], { failAfter: true })
				}

				return blobResp(other)
			},
			timeoutMs: 5000
		}
	)
	const out = await svc.downloadMedia(plainReq(blob, { directPath: '/v/g4' }))
	assert.deepEqual(out, blob)
	assert.ok(fetchedHosts.includes('mmg2.whatsapp.net'), `fetched ${fetchedHosts}`)
	svc.dispose()
})

test('item 273 control: a restart with the same prefix still completes', async () => {
	const blob = blob74()
	const svc = new MediaService({ query: async () => mediaConnResult(['mmg.whatsapp.net']) }, undefined, {
		fetch: async (url, init) => {
			const range = init?.headers?.Range ?? null
			if (range === null) {
				return streamResp([blob.subarray(0, 30)], { failAfter: true })
			}

			return blobResp(blob)
		},
		timeoutMs: 5000
	})
	const out = await svc.downloadMedia(plainReq(blob, { directPath: '/v/g5' }))
	assert.deepEqual(out, blob)
	svc.dispose()
})

// ---- item 274: falsy stream chunks ---------------------------------------------------------------------------------------

test('item 274: falsy non-binary stream chunks take the non-binary verdict', async () => {
	const blob = blob74()
	const svc = new MediaService({ query: async () => mediaConnResult(['mmg.whatsapp.net']) }, undefined, {
		fetch: async () => streamResp([false, '', 0, blob]),
		timeoutMs: 5000
	})
	await assert.rejects(
		svc.downloadMedia(plainReq(blob, { directPath: '/v/g6' })),
		(err) => err instanceof KernelError && err.code === 'service/download-failed'
	)
	svc.dispose()
})

test('item 274 control: a clean chunk stream still downloads', async () => {
	const blob = blob74()
	const svc = new MediaService({ query: async () => mediaConnResult(['mmg.whatsapp.net']) }, undefined, {
		fetch: async () => streamResp([blob.subarray(0, 30), blob.subarray(30)]),
		timeoutMs: 5000
	})
	const out = await svc.downloadMedia(plainReq(blob, { directPath: '/v/g7' }))
	assert.deepEqual(out, blob)
	svc.dispose()
})
