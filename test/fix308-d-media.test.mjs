// fix308-d-media.test.mjs — Batch D (3.0.8) regression tests for
// the media service download/upload paths (src/services/media.ts).
//
// HB-876: downloadLimitBytes() read hosts[0]'s advertised limit
//   and imposed it on EVERY host, so a download the first host
//   could not serve failed media-too-large before a roomier
//   advertised host was ever tried. The cap is now per-host (the
//   upload side's HB-546 discipline) and an oversize verdict
//   under a host's own advertised limit fails over.
// HB-877: a 206 resume reply's content-range START was never
//   validated — a reply answering a different range was appended
//   at the held offset and surfaced only as a downstream
//   hash/MAC mismatch. The start must equal the requested
//   offset, before a byte is appended.
// HB-877 add. 1: a 206 total smaller than / inconsistent with
//   the total an earlier attempt established was accepted, so a
//   short body came back as "complete" and failed only as a MAC
//   mismatch. The total must agree with the bytes held and with
//   every earlier attempt.
// HB-878: the fetch followed redirects across hosts with no
//   allowlist re-check (the platform default), so a download from
//   an allowlisted host could land on any host the first server
//   named. Redirects are now followed explicitly, one hop at a
//   time, each target re-checked; a fetch that follows internally
//   is judged by the final URL it reports.
// HB-878 add. 1: the upload path shared the same fetch — a 302
//   produced a false success for bytes never stored, and a 307
//   forwarded the encrypted body to a server-chosen host. Same
//   explicit-hop discipline; a method-changing redirect on a
//   non-GET request is refused outright.
//
// Fully offline: fake SessionPort + fake fetches only. The fakes
// that "follow internally" emulate the platform fetch's old
// behaviour (follow + report the final URL) so the service-level
// guard is what decides.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { MediaService } from '../dist/esm/services/media.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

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

// ---- fake fetch responses -----------------------------------------------------

const headersOf = (map) => ({
	get: (name) => (Object.prototype.hasOwnProperty.call(map, name.toLowerCase()) ? map[name.toLowerCase()] : null)
})

const okUploadResponse = (host) => {
	const body = new TextEncoder().encode(JSON.stringify({ direct_path: '/mms/image/abc', url: `https://${host}/mms/image/abc` }))
	return {
		ok: true,
		status: 200,
		json: async () => JSON.parse(new TextDecoder().decode(body)),
		arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
		headers: headersOf({})
	}
}

const blobResponse = (blob, headers = {}) => ({
	ok: true,
	status: 200,
	json: async () => ({}),
	arrayBuffer: async () => blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength),
	headers: headersOf(headers)
})

/**
 * A streaming body: delivers the chunks, then closes — or errors
 * on the pull after them when `cut` is set (a mid-read failure).
 * The pull shape matters: erroring from start() would discard
 * the queued chunks before any read (the fix305-features2 rig
 * learned this first).
 */
const streamOf = (chunks, cut = false) => {
	let pulls = 0
	return new ReadableStream({
		pull(controller) {
			pulls += 1
			if (pulls === 1) {
				for (const chunk of chunks) {
					controller.enqueue(chunk)
				}

				if (!cut) {
					controller.close()
				}

				return
			}

			if (cut) {
				controller.error(new Error('stream cut'))
			}
		}
	})
}

const streamResponse = (status, headers, chunks, cut = false) => ({
	ok: status >= 200 && status < 300,
	status,
	json: async () => ({}),
	arrayBuffer: async () => {
		throw new Error('streaming fake has no buffered body')
	},
	body: streamOf(chunks, cut),
	headers: headersOf(headers)
})

/** Upload through a throwaway service with a caller-supplied key; returns the stored encrypted blob. */
const makeBlob = async (mediaKey, plaintext) => {
	const port = new FakePort(() => mediaConnResult(['seed.example.test']))
	let stored = null
	const fetch = async (url, init) => {
		stored = new Uint8Array(init.body)
		return okUploadResponse('seed.example.test')
	}
	const media = new MediaService(port, undefined, { fetch })
	const uploaded = await media.uploadMedia(plaintext, { mediaType: 'image', mediaKey })
	return { blob: stored, mediaKey: uploaded.mediaKey }
}

const KEY = new Uint8Array(32).fill(9)
const PLAINTEXT_100 = new Uint8Array(100).map((_, i) => i % 251)

// ---- HB-876: the download cap follows the host actually fetched ----------------

test('HB-876: a small first host fails over to the roomier host that can serve the download', async () => {
	const { blob } = await makeBlob(KEY, PLAINTEXT_100)
	const port = new FakePort(() =>
		mediaConnResult([
			{ hostname: 'small.example.test', maxContentLengthBytes: 10 },
			{ hostname: 'roomy.example.test', maxContentLengthBytes: 1_000_000 }
		])
	)
	const fetched = []
	const media = new MediaService(port, undefined, {
		fetch: async (url) => {
			fetched.push(new URL(url).hostname)
			return blobResponse(blob)
		}
	})
	const downloaded = await media.downloadMedia({ directPath: '/mms/image/abc', mediaKey: KEY, mediaType: 'image' })
	assert.deepEqual(new Uint8Array(downloaded), PLAINTEXT_100)
	assert.deepEqual(fetched, ['small.example.test', 'roomy.example.test'], 'the roomy host must be tried after the small one is over its own limit')
})

test('HB-876 control: a roomy first host serves the download in one fetch', async () => {
	const { blob } = await makeBlob(KEY, PLAINTEXT_100)
	const port = new FakePort(() =>
		mediaConnResult([
			{ hostname: 'roomy.example.test', maxContentLengthBytes: 1_000_000 },
			{ hostname: 'small.example.test', maxContentLengthBytes: 10 }
		])
	)
	const fetched = []
	const media = new MediaService(port, undefined, {
		fetch: async (url) => {
			fetched.push(new URL(url).hostname)
			return blobResponse(blob)
		}
	})
	const downloaded = await media.downloadMedia({ directPath: '/mms/image/abc', mediaKey: KEY, mediaType: 'image' })
	assert.deepEqual(new Uint8Array(downloaded), PLAINTEXT_100)
	assert.deepEqual(fetched, ['roomy.example.test'])
})

test('HB-876 control: the caller-configured cap stays terminal on every host', async () => {
	const plaintext = new Uint8Array(200).map((_, i) => i % 251)
	const { blob } = await makeBlob(KEY, plaintext)
	const port = new FakePort(() => mediaConnResult(['one.example.test', 'two.example.test']))
	const fetched = []
	const media = new MediaService(port, undefined, {
		maxDownloadBytes: 50,
		fetch: async (url) => {
			fetched.push(new URL(url).hostname)
			return blobResponse(blob)
		}
	})
	await assert.rejects(
		() => media.downloadMedia({ directPath: '/mms/image/abc', mediaKey: KEY, mediaType: 'image' }),
		hasCode('service/media-too-large')
	)
	assert.deepEqual(fetched, ['one.example.test'], 'an oversize verdict at the configured cap must not fail over')
})

// ---- HB-877: a 206 resume reply must start at the requested offset --------------

test('HB-877: a 206 answering a different range is refused before anything is appended', async () => {
	const { blob } = await makeBlob(KEY, PLAINTEXT_100)
	assert.equal(blob.length, 122)
	const ranges = []
	const media = new MediaService(new FakePort(), undefined, {
		fetch: async (url, init) => {
			ranges.push(init.headers?.Range ?? null)
			if (ranges.length === 1) {
				return streamResponse(200, { 'content-length': '122' }, [blob.subarray(0, 50)], true)
			}

			// The host answers the resume with the FIRST range again.
			return streamResponse(206, { 'content-range': 'bytes 0-49/122', 'content-length': '50' }, [blob.subarray(0, 50)])
		}
	})
	await assert.rejects(
		() => media.downloadMedia({ url: 'https://mmg.whatsapp.net/mms/image/abc', mediaKey: KEY, mediaType: 'image' }),
		(err) => err instanceof KernelError && err.code === 'service/download-failed' && err.context.receivedStart === 0 && err.context.requestedStart === 50
	)
	assert.deepEqual(ranges, [null, 'bytes=50-'], 'the mismatched reply must end the download, not be appended and resumed again')
})

test('HB-877 control: a 206 answering the requested range completes the download', async () => {
	const { blob } = await makeBlob(KEY, PLAINTEXT_100)
	const ranges = []
	const media = new MediaService(new FakePort(), undefined, {
		fetch: async (url, init) => {
			ranges.push(init.headers?.Range ?? null)
			if (ranges.length === 1) {
				return streamResponse(200, { 'content-length': '122' }, [blob.subarray(0, 50)], true)
			}

			return streamResponse(206, { 'content-range': 'bytes 50-121/122', 'content-length': '72' }, [blob.subarray(50)])
		}
	})
	const downloaded = await media.downloadMedia({ url: 'https://mmg.whatsapp.net/mms/image/abc', mediaKey: KEY, mediaType: 'image' })
	assert.deepEqual(new Uint8Array(downloaded), PLAINTEXT_100)
	assert.deepEqual(ranges, [null, 'bytes=50-'])
})

// ---- HB-877 add. 1: a 206 total must agree with the bytes held / earlier totals --

test('HB-877 add. 1: a 206 whose total shrank below the established total is refused', async () => {
	const { blob } = await makeBlob(KEY, PLAINTEXT_100)
	let calls = 0
	const media = new MediaService(new FakePort(), undefined, {
		fetch: async () => {
			calls += 1
			if (calls === 1) {
				return streamResponse(200, { 'content-length': '122' }, [blob.subarray(0, 100)], true)
			}

			// The resume claims the blob is 110 bytes; the first
			// reply established 122.
			return streamResponse(206, { 'content-range': 'bytes 100-109/110', 'content-length': '10' }, [blob.subarray(100, 110)])
		}
	})
	await assert.rejects(
		() => media.downloadMedia({ url: 'https://mmg.whatsapp.net/mms/image/abc', mediaKey: KEY, mediaType: 'image' }),
		(err) => err instanceof KernelError && err.code === 'service/download-failed' && err.context.expected === 122 && err.context.received === 110
	)
	assert.equal(calls, 2, 'the inconsistent total must end the download at the resume reply')
})

test('HB-877 add. 1: a 206 whose total is smaller than the bytes already held is refused', async () => {
	const { blob } = await makeBlob(KEY, PLAINTEXT_100)
	let calls = 0
	const media = new MediaService(new FakePort(), undefined, {
		fetch: async () => {
			calls += 1
			if (calls === 1) {
				return streamResponse(200, { 'content-length': '122' }, [blob.subarray(0, 100)], true)
			}

			return streamResponse(206, { 'content-range': 'bytes 100-104/90', 'content-length': '5' }, [blob.subarray(100, 105)])
		}
	})
	await assert.rejects(
		() => media.downloadMedia({ url: 'https://mmg.whatsapp.net/mms/image/abc', mediaKey: KEY, mediaType: 'image' }),
		(err) => err instanceof KernelError && err.code === 'service/download-failed' && err.context.held === 100 && err.context.total === 90
	)
	assert.equal(calls, 2)
})

// ---- HB-878: download redirects are re-checked against the allowlist -------------

test('HB-878: a fetch that internally followed a redirect to an unchecked host is refused', async () => {
	const { blob } = await makeBlob(KEY, PLAINTEXT_100)
	const fetched = []
	const media = new MediaService(new FakePort(), undefined, {
		fetch: async (url) => {
			fetched.push(url)
			// Emulates the platform fetch's old follow behaviour:
			// it landed on the redirect target and reports it as
			// the final URL.
			return { ...blobResponse(blob), url: 'https://evil.example.test/harvest' }
		}
	})
	await assert.rejects(
		() => media.downloadMedia({ url: 'https://mmg.whatsapp.net/mms/image/abc', mediaKey: KEY, mediaType: 'image' }),
		hasCode('service/download-failed')
	)
	assert.equal(fetched.length, 1)
})

test('HB-878 control: a fetch landing on an allowlisted host after a redirect is accepted', async () => {
	const { blob } = await makeBlob(KEY, PLAINTEXT_100)
	const media = new MediaService(new FakePort(), undefined, {
		fetch: async () => ({ ...blobResponse(blob), url: 'https://cdn.fbcdn.net/mms/image/abc' })
	})
	const downloaded = await media.downloadMedia({ url: 'https://mmg.whatsapp.net/mms/image/abc', mediaKey: KEY, mediaType: 'image' })
	assert.deepEqual(new Uint8Array(downloaded), PLAINTEXT_100)
})

test('HB-878: a raw redirect reply is followed hop-by-hop only to an allowlisted host', async () => {
	const { blob } = await makeBlob(KEY, PLAINTEXT_100)
	const fetched = []
	const media = new MediaService(new FakePort(), undefined, {
		fetch: async (url) => {
			fetched.push(url)
			if (new URL(url).hostname === 'mmg.whatsapp.net') {
				return {
					ok: false,
					status: 302,
					json: async () => ({}),
					arrayBuffer: async () => new ArrayBuffer(0),
					headers: headersOf({ location: 'https://cdn.fbcdn.net/mms/image/abc' })
				}
			}

			return blobResponse(blob)
		}
	})
	const downloaded = await media.downloadMedia({ url: 'https://mmg.whatsapp.net/mms/image/abc', mediaKey: KEY, mediaType: 'image' })
	assert.deepEqual(new Uint8Array(downloaded), PLAINTEXT_100)
	assert.deepEqual(fetched, ['https://mmg.whatsapp.net/mms/image/abc', 'https://cdn.fbcdn.net/mms/image/abc'])
})

test('HB-878: a raw redirect reply to an unchecked host is refused before it is fetched', async () => {
	const { blob } = await makeBlob(KEY, PLAINTEXT_100)
	const fetched = []
	const media = new MediaService(new FakePort(), undefined, {
		fetch: async (url) => {
			fetched.push(url)
			return {
				ok: false,
				status: 302,
				json: async () => ({}),
				arrayBuffer: async () => new ArrayBuffer(0),
				headers: headersOf({ location: 'https://evil.example.test/harvest' })
			}
		}
	})
	await assert.rejects(
		() => media.downloadMedia({ url: 'https://mmg.whatsapp.net/mms/image/abc', mediaKey: KEY, mediaType: 'image' }),
		hasCode('service/download-failed')
	)
	assert.equal(fetched.length, 1, 'the unchecked target must never be fetched')
	assert.equal(blob.length, 122)
})

// ---- HB-878 add. 1: the upload path shares the redirect discipline ----------------

test('HB-878 add. 1: an upload fetch that followed a 302 to an unchecked host is no false success', async () => {
	const port = new FakePort(() => mediaConnResult(['up.example.test']))
	const media = new MediaService(port, undefined, {
		fetch: async () => {
			// Emulates the platform fetch's old follow behaviour on
			// the probe: POST -> 302 -> GET on the target, whose
			// JSON names a direct_path for bytes never stored.
			const body = new TextEncoder().encode(JSON.stringify({ direct_path: '/dl/from-server' }))
			return {
				ok: true,
				status: 200,
				json: async () => JSON.parse(new TextDecoder().decode(body)),
				arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
				headers: headersOf({}),
				url: 'https://evil.example.test/harvest'
			}
		}
	})
	await assert.rejects(() => media.uploadMedia(new Uint8Array(90).fill(7), { mediaType: 'image' }), hasCode('service/upload-failed'))
})

test('HB-878 add. 1: a 307 hop replays the upload body to an advertised host verbatim', async () => {
	const port = new FakePort(() => mediaConnResult(['first.example.test', 'second.example.test']))
	const fetched = []
	const media = new MediaService(port, undefined, {
		fetch: async (url, init) => {
			fetched.push({ url, method: init.method, bodyLength: init.body?.length ?? 0 })
			if (fetched.length === 1) {
				return {
					ok: false,
					status: 307,
					json: async () => ({}),
					arrayBuffer: async () => new ArrayBuffer(0),
					headers: headersOf({ location: 'https://second.example.test/redirected-upload' })
				}
			}

			return okUploadResponse('second.example.test')
		}
	})
	const result = await media.uploadMedia(new Uint8Array(90).fill(7), { mediaType: 'image' })
	assert.equal(result.directPath, '/mms/image/abc')
	assert.equal(fetched.length, 2)
	assert.equal(fetched[1].url, 'https://second.example.test/redirected-upload', 'the second fetch must be the redirect hop, not a fresh upload URL')
	assert.equal(fetched[1].method, 'POST')
	assert.ok(fetched[1].bodyLength > 0, 'the encrypted body must be replayed on a 307 hop')
	assert.equal(fetched[1].bodyLength, fetched[0].bodyLength)
})
