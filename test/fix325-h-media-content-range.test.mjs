// fix325-h-media-content-range.test.mjs — batch
// 3.0.25 item 110 (HB-1081): a 206 whose
// Content-Range carried the RFC's unknown-total form
// (`bytes 0-3/*`) was unparseable, so the segment
// was judged as the whole blob and the download died
// on a hash verdict instead of resuming. The unknown
// total now resumes until the host answers 416 or
// the resume budget ends. Trials fail without the
// fix; controls pin numeric totals.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { MediaService } from '../dist/esm/services/media.js'

const sha = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())

const mediaConnResult = (hosts) => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'media_conn', attrs: { auth: 'AUTH1', ttl: '3600' }, content: hosts.map((hostname) => ({ tag: 'host', attrs: { hostname } })) }]
})

const segmentResp = (bytes, contentRange) => ({
	ok: true,
	status: 206,
	json: async () => ({}),
	arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
	body: null,
	headers: {
		get: (n) => {
			if (n === 'content-range') {
				return contentRange
			}

			if (n === 'content-length') {
				return String(bytes.length)
			}

			return null
		}
	}
})

const plainReq = (blob, extra = {}) => {
	const h = sha(blob)
	return { mediaType: 'image', fileSha256: h, fileEncSha256: h, ...extra }
}

test('item 110: an unknown-total Content-Range resumes to completion', async () => {
	const blob = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])
	const ranges = []
	const svc = new MediaService({ query: async () => mediaConnResult(['mmg.whatsapp.net']) }, undefined, {
		fetch: async (url, init) => {
			const range = init?.headers?.range ?? init?.headers?.Range ?? null
			ranges.push(range)
			if (range === null) {
				return segmentResp(blob.subarray(0, 4), 'bytes 0-3/*')
			}

			if (String(range).includes('bytes=8-')) {
				return {
					ok: false,
					status: 416,
					json: async () => ({}),
					arrayBuffer: async () => new ArrayBuffer(0),
					body: null,
					headers: { get: () => null }
				}
			}

			return segmentResp(blob.subarray(4, 8), 'bytes 4-7/*')
		},
		timeoutMs: 5000
	})
	const out = await svc.downloadMedia(plainReq(blob, { directPath: '/v/c1' }))
	assert.deepEqual(out, blob)
	assert.equal(ranges.length, 3)
	assert.match(String(ranges[1]), /bytes=4-/)
	assert.match(String(ranges[2]), /bytes=8-/)
	svc.dispose()
})

test('item 110: an unknown total ends on the host 416', async () => {
	const blob = new Uint8Array([1, 2, 3, 4])
	let calls = 0
	const svc = new MediaService({ query: async () => mediaConnResult(['mmg.whatsapp.net']) }, undefined, {
		fetch: async (url, init) => {
			calls += 1
			const range = init?.headers?.range ?? init?.headers?.Range ?? null
			if (range === null) {
				return segmentResp(blob, 'bytes 0-3/*')
			}

			return {
				ok: false,
				status: 416,
				json: async () => ({}),
				arrayBuffer: async () => new ArrayBuffer(0),
				body: null,
				headers: { get: () => null }
			}
		},
		timeoutMs: 5000
	})
	const out = await svc.downloadMedia(plainReq(blob, { directPath: '/v/c2' }))
	assert.deepEqual(out, blob)
	assert.equal(calls, 2)
	svc.dispose()
})

test('item 110 control: a numeric total still resumes and completes', async () => {
	const blob = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])
	const svc = new MediaService({ query: async () => mediaConnResult(['mmg.whatsapp.net']) }, undefined, {
		fetch: async (url, init) => {
			const range = init?.headers?.range ?? init?.headers?.Range ?? null
			if (range === null) {
				return segmentResp(blob.subarray(0, 4), 'bytes 0-3/8')
			}

			return segmentResp(blob.subarray(4, 8), 'bytes 4-7/8')
		},
		timeoutMs: 5000
	})
	const out = await svc.downloadMedia(plainReq(blob, { directPath: '/v/c3' }))
	assert.deepEqual(out, blob)
	svc.dispose()
})
