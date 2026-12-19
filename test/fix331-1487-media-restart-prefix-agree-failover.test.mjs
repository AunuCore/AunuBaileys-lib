// fix331-fix1487 — batch 3.0.31 (HB-877 addendum 22,
// run-3054): a 200 restart body whose prefix agrees with
// the held bytes but whose full body is a different
// blob earned the terminal integrity verdict — the
// restart is a second serving by the same host, and
// shared CBC prefixes agree across blobs, so its
// integrity failure is that host's inconsistency. The
// restart replacement now rides the untrusted flag like
// a ranged resume, so the failure fails over to a
// healthy host. Blobs are genuine CBC output built
// through the real upload path under one mediaKey.
// Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { MediaService } from '../dist/esm/services/media.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const mediaConnResult = (auth, hosts) =>
	node('iq', { type: 'result' }, [
		node('media_conn', { auth, ttl: '3600' }, hosts.map((hostname) => node('host', { hostname })))
	])

class FakePort {
	constructor(responder) {
		this.responder = responder
		this.queries = 0
	}

	async query(queriedNode) {
		this.queries += 1
		return this.responder(queriedNode, this.queries)
	}
}

const sha256 = (b) => new Uint8Array(createHash('sha256').update(b).digest())
const mediaKey = new Uint8Array(32).fill(7)
const plainX = new Uint8Array(400)
for (let i = 0; i < plainX.length; i++) {
	plainX[i] = (i * 31 + 5) & 0xff
}

const plainY = new Uint8Array(plainX)
for (let i = 200; i < plainY.length; i++) {
	plainY[i] = (i * 17 + 99) & 0xff
}

// plainX and plainY share their first 200 plaintext
// bytes, so under the derived-IV CBC their ciphertexts
// share the first 192 bytes (12 blocks).
const captureUpload = async (plaintext) => {
	const port = new FakePort(() => mediaConnResult('auth-1', ['mmg.whatsapp.net']))
	let captured
	const fetchFn = async (url, init) => {
		captured = new Uint8Array(init.body)
		const body = new TextEncoder().encode(
			JSON.stringify({ direct_path: '/v/testblob123', url: 'https://mmg.whatsapp.net/v/testblob123' })
		)
		return {
			ok: true,
			status: 200,
			url,
			headers: { get: () => null },
			arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
			json: async () => JSON.parse(new TextDecoder().decode(body))
		}
	}
	const svc = new MediaService(port, undefined, { fetch: fetchFn, now: () => 1_700_000_000_000 })
	await svc.uploadMedia(plaintext, { mediaType: 'image', mediaKey })
	return captured
}

const blobX = await captureUpload(plainX)
const blobY = await captureUpload(plainY)
let sharedPrefix = 0
while (sharedPrefix < Math.min(blobX.length, blobY.length) && blobX[sharedPrefix] === blobY[sharedPrefix]) {
	sharedPrefix += 1
}

const streamOf = (chunks, failAtEnd = false) => ({
	getReader: () => {
		let index = 0
		return {
			read: async () => {
				if (index < chunks.length) {
					const value = chunks[index]
					index += 1
					return { done: false, value }
				}

				if (failAtEnd) {
					throw new Error('stream reset')
				}

				return { done: true, value: undefined }
			},
			cancel: async () => {}
		}
	},
	cancel: async () => {}
})

const downloadRequest = {
	directPath: '/v/testblob123',
	mediaKey,
	mediaType: 'image',
	fileSha256: sha256(plainX),
	fileEncSha256: sha256(blobX)
}

const wholeBlobResponse = (url, blob) => ({
	ok: true,
	status: 200,
	url,
	headers: { get: (name) => (name === 'content-length' ? String(blob.length) : null) },
	body: streamOf([blob]),
	arrayBuffer: async () => blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength),
	json: async () => ({})
})

test('fix1487 setup: the two blobs share a genuine CBC prefix', () => {
	assert.equal(sharedPrefix, 192)
})

test('fix1487 control: a single clean serving of blob X downloads whole', async () => {
	const port = new FakePort(() => mediaConnResult('auth-1', ['h1.whatsapp.net', 'h2.whatsapp.net']))
	const fetchFn = async (url) => wholeBlobResponse(url, blobX)
	const svc = new MediaService(port, undefined, { fetch: fetchFn, now: () => 1_700_000_000_000 })
	const result = await svc.downloadMedia({ ...downloadRequest })
	assert.deepEqual([...sha256(result)], [...sha256(plainX)])
})

test('fix1487: a prefix-agreeing restart serving another blob fails over to the healthy host', async () => {
	const calls = { h1: 0, h2: 0 }
	const port = new FakePort(() => mediaConnResult('auth-1', ['h1.whatsapp.net', 'h2.whatsapp.net']))
	const fetchFn = async (url) => {
		if (url.includes('h2.whatsapp.net')) {
			calls.h2 += 1
			return wholeBlobResponse(url, blobX)
		}

		calls.h1 += 1
		if (calls.h1 === 1) {
			return {
				ok: true,
				status: 200,
				url,
				headers: { get: () => null },
				body: streamOf([blobX.subarray(0, 100)], true),
				arrayBuffer: async () => new ArrayBuffer(0),
				json: async () => ({})
			}
		}

		return wholeBlobResponse(url, blobY)
	}
	const svc = new MediaService(port, undefined, { fetch: fetchFn, now: () => 1_700_000_000_000 })
	const result = await svc.downloadMedia({ ...downloadRequest })
	assert.deepEqual([...sha256(result)], [...sha256(plainX)])
	assert.equal(calls.h1, 2)
	assert.equal(calls.h2, 1)
})

test('fix1487 control: a ranged mix still fails over (addendum 20 shape)', async () => {
	const calls = { h1: 0, h2: 0 }
	const port = new FakePort(() => mediaConnResult('auth-1', ['h1.whatsapp.net', 'h2.whatsapp.net']))
	const fetchFn = async (url) => {
		if (url.includes('h2.whatsapp.net')) {
			calls.h2 += 1
			return wholeBlobResponse(url, blobX)
		}

		calls.h1 += 1
		if (calls.h1 === 1) {
			return {
				ok: true,
				status: 200,
				url,
				headers: { get: (name) => (name === 'content-length' ? String(blobX.length) : null) },
				body: streamOf([blobX.subarray(0, 100)], true),
				arrayBuffer: async () => new ArrayBuffer(0),
				json: async () => ({})
			}
		}

		const segment = blobY.subarray(100)
		return {
			ok: true,
			status: 206,
			url,
			headers: {
				get: (name) =>
					name === 'content-range' ? `bytes 100-${blobX.length - 1}/${blobX.length}` : name === 'content-length' ? String(segment.length) : null
			},
			body: streamOf([segment]),
			arrayBuffer: async () => segment.buffer.slice(segment.byteOffset, segment.byteOffset + segment.byteLength),
			json: async () => ({})
		}
	}
	const svc = new MediaService(port, undefined, { fetch: fetchFn, now: () => 1_700_000_000_000 })
	const result = await svc.downloadMedia({ ...downloadRequest })
	assert.deepEqual([...sha256(result)], [...sha256(plainX)])
	assert.equal(calls.h2, 1)
})
