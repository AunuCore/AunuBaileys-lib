// fix321-media-download-generation.test.mjs — batch 3.0.21
// item 31 (HB-698 addendum 35): the download path checked
// disposal without the generation, so a dispose+restart
// during an in-flight download let the stale work continue
// (resume fetches, failover attempts, decryption) under the
// revived service until the final generation gate refused
// it with service/disposed from a live, healthy service.
// Trials fail without the fix: stale fetches keep issuing.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { MediaService } from '../dist/esm/services/media.js'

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

const plainReq = (blob, url) => {
	const h = sha(blob)
	return { url, mediaType: 'image', fileSha256: h, fileEncSha256: h }
}

/** A response whose stream delivers one chunk then resets — the resume trigger. */
const streamFailResp = (chunkBytes, total) => {
	let reads = 0
	return {
		ok: true,
		status: 200,
		json: async () => ({}),
		arrayBuffer: async () => new ArrayBuffer(0),
		body: {
			getReader: () => ({
				read: async () => {
					reads += 1
					if (reads === 1) {
						return { done: false, value: chunkBytes }
					}

					throw new Error('reset')
				},
				cancel() {}
			})
		},
		headers: { get: (n) => (n === 'content-length' ? String(total) : null) }
	}
}

const deferred = () => {
	let resolve
	const promise = new Promise((r) => {
		resolve = r
	})
	return { promise, resolve }
}

const tick = () => new Promise((r) => setTimeout(r, 10))

test('item 31: dispose+restart mid-download stops the stale resume fetch', async () => {
	const blob = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
	const gate = deferred()
	let fetchCalls = 0
	const svc = mkMedia(async () => {
		fetchCalls += 1
		if (fetchCalls === 1) {
			await gate.promise
			return streamFailResp(blob.slice(0, 4), blob.length)
		}

		return respOf(blob)
	})
	const pending = svc.downloadMedia(plainReq(blob, 'https://mmg.whatsapp.net/v/b1'))
	await tick()
	assert.equal(fetchCalls, 1)
	svc.dispose()
	svc.start()
	gate.resolve()
	await assert.rejects(pending, hasCode('service/disposed'))
	assert.equal(fetchCalls, 1, 'no resume fetch leaves for the dead generation')

	// The revived service serves a fresh download normally.
	assert.deepEqual(await svc.downloadMedia(plainReq(blob, 'https://mmg.whatsapp.net/v/b1')), blob)
})

test('item 31: dispose+restart mid-download stops the stale failover attempt', async () => {
	const blob = new Uint8Array([10, 20, 30, 40])
	const gate = deferred()
	const fetchedUrls = []
	const svc = mkMedia(async (url) => {
		fetchedUrls.push(url)
		if (fetchedUrls.length === 1) {
			await gate.promise
			return { ok: false, status: 500, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0), body: null, headers: { get: () => null } }
		}

		return respOf(blob)
	}, ['mmg.whatsapp.net', 'mmg2.whatsapp.net'])
	const h = sha(blob)
	const pending = svc.downloadMedia({ directPath: '/v/b1', mediaType: 'image', fileSha256: h, fileEncSha256: h })
	await tick()
	assert.equal(fetchedUrls.length, 1)
	svc.dispose()
	svc.start()
	gate.resolve()
	await assert.rejects(pending, hasCode('service/disposed'))
	assert.equal(fetchedUrls.length, 1, 'no failover fetch leaves for the dead generation')
})

test('item 31 controls: plain dispose still refuses; an undisturbed download succeeds', async () => {
	const blob = new Uint8Array([10, 20, 30, 40])
	const gate = deferred()
	let fetchCalls = 0
	const svc = mkMedia(async () => {
		fetchCalls += 1
		await gate.promise
		return respOf(blob)
	})
	const pending = svc.downloadMedia(plainReq(blob, 'https://mmg.whatsapp.net/v/b1'))
	await tick()
	svc.dispose()
	gate.resolve()
	await assert.rejects(pending, hasCode('service/disposed'))
	assert.equal(fetchCalls, 1)

	const svc2 = mkMedia(async () => respOf(blob))
	assert.deepEqual(await svc2.downloadMedia(plainReq(blob, 'https://mmg.whatsapp.net/v/b1')), blob)
})
