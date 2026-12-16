// Fix 3.0.2 regression tests for the media service:
// SCAN-G1 (uploadMedia accepted a length-32 STRING mediaKey, which
// `new Uint8Array(<string>)` turns into a zero-length, publicly
// derivable key) and SCAN-X2 (media_conn / custom upload hostnames
// were interpolated verbatim into fetch URLs, so URL metacharacters
// steered the fetch — and the upload auth — to an unintended host).
// Fully offline: fake SessionPort + fake fetches only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MediaService } from '../dist/esm/services/media.js'

// ---- fake SessionPort -------------------------------------------------------

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const iqResult = (content) => node('iq', { type: 'result' }, content)

const mediaConnResult = (hosts, ttl = '3600') =>
	iqResult([
		node(
			'media_conn',
			{ auth: 'auth-token', ttl },
			hosts.map((entry) => {
				const hostname = typeof entry === 'string' ? entry : entry.hostname
				const attrs = { hostname }
				if (typeof entry === 'object' && entry.maxContentLengthBytes !== undefined) {
					attrs.maxContentLengthBytes = String(entry.maxContentLengthBytes)
				}

				return node('host', attrs)
			})
		)
	])

class FakePort {
	constructor(responder) {
		this.queries = []
		this.responder = responder ?? null
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
	}

	sendNode() {}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		if (!this.responder) {
			throw new Error('fake port has no responder configured')
		}

		return this.responder(queriedNode)
	}

	onNode() {
		return () => {}
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: this.me, registrationId: 42 }
	}

	get signal() {
		return undefined
	}

	get identity() {
		return undefined
	}
}

const okUploadResponse = (host) => {
	// HB-638: the upload path no longer calls response.json() — it
	// reads the body bounded and JSON.parses it — so the fake must
	// carry the JSON bytes through arrayBuffer like a real Response.
	const body = new TextEncoder().encode(JSON.stringify({ direct_path: '/mms/image/abc', url: `https://${host}/mms/image/abc` }))
	return {
		ok: true,
		status: 200,
		json: async () => JSON.parse(new TextDecoder().decode(body)),
		arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)
	}
}

const blobResponse = (blob) => ({
	ok: true,
	status: 200,
	json: async () => ({}),
	arrayBuffer: async () => blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength)
})

/** Upload through a throwaway service with a caller-supplied valid key; returns the stored encrypted blob. */
const makeBlobWithKey = async (mediaKey) => {
	const port = new FakePort(() => mediaConnResult(['seed.example.test']))
	let stored = null
	const fetch = async (url, init) => {
		stored = new Uint8Array(init.body)
		return okUploadResponse('seed.example.test')
	}
	const media = new MediaService(port, undefined, { fetch })
	const plaintext = new TextEncoder().encode('hello media world')
	const uploaded = await media.uploadMedia(plaintext, { mediaType: 'image', mediaKey })
	return { plaintext, mediaKey: uploaded.mediaKey, blob: stored }
}

// ---- SCAN-G1: uploadMedia mediaKey must be 32 BYTES --------------------------

test('SCAN-G1: a 32-character string mediaKey is rejected, never converted into an empty key', async () => {
	const port = new FakePort(() => mediaConnResult(['good.example.test']))
	let fetchCalls = 0
	const media = new MediaService(port, undefined, {
		fetch: async () => {
			fetchCalls += 1
			return okUploadResponse('good.example.test')
		}
	})
	await assert.rejects(
		() => media.uploadMedia(new TextEncoder().encode('secret image'), { mediaType: 'image', mediaKey: 'a'.repeat(32) }),
		(err) => err.code === 'service/invalid-request'
	)
	assert.equal(fetchCalls, 0, 'no upload may be attempted under a malformed key')
	assert.equal(port.queries.length, 0, 'the key gate fires before any media_conn query')
})

test('SCAN-G1: a wrong-length byte mediaKey is rejected instead of silently replaced', async () => {
	const port = new FakePort(() => mediaConnResult(['good.example.test']))
	const media = new MediaService(port, undefined, { fetch: async () => okUploadResponse('good.example.test') })
	await assert.rejects(
		() => media.uploadMedia(new TextEncoder().encode('secret image'), { mediaType: 'image', mediaKey: new Uint8Array(16) }),
		(err) => err.code === 'service/invalid-request'
	)
})

test('SCAN-G1: a valid 32-byte mediaKey is used verbatim and roundtrips through downloadMedia', async () => {
	const supplied = new Uint8Array(32)
	for (let i = 0; i < 32; i += 1) {
		supplied[i] = i + 1
	}

	const { plaintext, mediaKey, blob } = await makeBlobWithKey(supplied)
	assert.deepEqual(mediaKey, supplied, 'the returned key must be the supplied key, byte for byte')

	const port = new FakePort(() => mediaConnResult(['good.example.test']))
	const media = new MediaService(port, undefined, { fetch: async () => blobResponse(blob) })
	const downloaded = await media.downloadMedia({ directPath: '/mms/image/abc', mediaKey, mediaType: 'image' })
	assert.deepEqual(new Uint8Array(downloaded), plaintext)
})

test('SCAN-G1 sibling gate: downloadMedia rejects a string mediaKey at the gate', async () => {
	const port = new FakePort(() => mediaConnResult(['good.example.test']))
	let fetchCalls = 0
	const media = new MediaService(port, undefined, {
		fetch: async () => {
			fetchCalls += 1
			return blobResponse(new Uint8Array(64))
		}
	})
	await assert.rejects(
		() => media.downloadMedia({ directPath: '/mms/image/abc', mediaKey: 'a'.repeat(32), mediaType: 'image' }),
		(err) => err.code === 'service/invalid-request'
	)
	assert.equal(fetchCalls, 0)
})

// ---- SCAN-X2: hostnames interpolated into fetch URLs must be plain ----------

test('SCAN-X2: a media_conn hostname carrying userinfo metacharacters is dropped from upload hosts', async () => {
	const port = new FakePort(() => mediaConnResult(['mmg.whatsapp.net@evil.example', 'good.example.test']))
	const fetched = []
	const media = new MediaService(port, undefined, {
		fetch: async (url) => {
			fetched.push(url)
			return okUploadResponse(new URL(url).hostname)
		}
	})
	await media.uploadMedia(new TextEncoder().encode('hello'), { mediaType: 'image' })
	assert.deepEqual(
		fetched.map((url) => new URL(url).hostname),
		['good.example.test'],
		'the metacharacter host must never be fetched (the upload URL carries the connection auth)'
	)
	assert.ok(fetched.every((url) => !url.includes('evil.example')))
})

test('SCAN-X2: when every media_conn hostname is malformed the upload fails structured, fetching nothing', async () => {
	const port = new FakePort(() => mediaConnResult(['127.0.0.1:9999/internal']))
	let fetchCalls = 0
	const media = new MediaService(port, undefined, {
		fetch: async () => {
			fetchCalls += 1
			return okUploadResponse('unused.example.test')
		}
	})
	await assert.rejects(
		() => media.uploadMedia(new TextEncoder().encode('hello'), { mediaType: 'image' }),
		(err) => err.code === 'service/invalid-response'
	)
	assert.equal(fetchCalls, 0, 'an internal address from the wire must never be fetched')
})

test('SCAN-X2: a metacharacter custom upload host is refused at construction', async () => {
	// HB-975 addendum 57 supersedes the silent drop: a caller
	// host that is not a plain hostname refuses construction
	// structured, so the misconfiguration surfaces instead of
	// vanishing. Wire media_conn hosts still drop (above).
	const port = new FakePort(() => mediaConnResult(['good.example.test']))
	assert.throws(
		() =>
			new MediaService(port, undefined, {
				customUploadHosts: ['trusted.example@evil.example'],
				fetch: async (url) => okUploadResponse(new URL(url).hostname)
			}),
		(err) => err.code === 'service/invalid-request'
	)
})

test('SCAN-X2: download failover never fetches a metacharacter conn hostname', async () => {
	const key = new Uint8Array(32).fill(9)
	const { plaintext, blob } = await makeBlobWithKey(key)
	const port = new FakePort(() => mediaConnResult(['evil.example#@mmg.whatsapp.net', 'good.example.test']))
	const fetched = []
	const media = new MediaService(port, undefined, {
		fetch: async (url) => {
			fetched.push(url)
			return blobResponse(blob)
		}
	})
	const downloaded = await media.downloadMedia({ directPath: '/mms/image/abc', mediaKey: key, mediaType: 'image' })
	assert.deepEqual(new Uint8Array(downloaded), plaintext)
	assert.deepEqual(
		fetched.map((url) => new URL(url).hostname),
		['good.example.test']
	)
})

test('SCAN-X2: hostname normalisation keeps the per-host upload limit lookup working', async () => {
	const port = new FakePort(() =>
		mediaConnResult([
			{ hostname: 'Small.Example.Test', maxContentLengthBytes: 10 },
			{ hostname: 'roomy.example.test', maxContentLengthBytes: 1_000_000 }
		])
	)
	const tried = []
	const media = new MediaService(port, undefined, {
		fetch: async (url) => {
			const host = new URL(url).hostname
			tried.push(host)
			return okUploadResponse(host)
		}
	})
	await media.uploadMedia(new Uint8Array(100).fill(7), { mediaType: 'image' })
	assert.deepEqual(tried, ['roomy.example.test'], 'the over-limit host must still be skipped after normalisation')
})
