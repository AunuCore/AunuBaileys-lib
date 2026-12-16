// fix309-d-media.test.mjs — Batch D (3.0.9) regression tests for
// the media service download/upload paths (src/services/media.ts)
// and the view-once downloader (src/services/view-once-download.ts).
//
// HB-877 add. 2: a 206 resume reply WITHOUT a content-range header
//   was appended blind at the requested offset — the segment's
//   actual offset was never validated, so a wrong-offset segment
//   surfaced only as a downstream hash/MAC mismatch. A 206 must
//   carry a parseable content-range (RFC 9110 §14.4); without one
//   the reply is refused at the resume gate.
// HB-877 add. 3: a 200 answering a ranged request restated the
//   total unchecked — the knownTotal consistency check was gated
//   on the reply being ranged, so a contradicting restart total
//   overwrote the established total and the short body failed
//   only downstream. The check now applies to every reply.
// HB-877 add. 4: a 206 answering a request that carried NO Range
//   was accepted as a complete body — `ranged` required
//   offset > 0, so a first-attempt 206 skipped every validation
//   and its content-range was never read. A 206 is now validated
//   as a partial reply wherever it lands.
// HB-878 add. 2: assertFinalUrlAllowed returned early when the
//   final hostname matched the requested one, without checking
//   the scheme — an http:// landing on the same host (a scheme
//   downgrade) passed. The scheme is now judged first.
// HB-764 add. 1: readBoundedBody looped with no iteration bound —
//   a stream whose reads keep resolving without delivering bytes
//   (empty chunks, or reads resolving with no value) never trips
//   the byte cap, and its microtask spin starves the abort timer,
//   so the call hung forever at full CPU. The read loop now
//   re-checks the fetch deadline against the wall clock.
// HB-900: after a force-refresh, the failover loops never
//   re-evaluated `tried` — with a single-host media_conn one
//   transient failure (or one stale-auth rejection) killed the
//   call while the freshly fetched auth went unused. A refresh
//   that changes the connection's auth now clears `tried` (the
//   attempt budget is counted separately and still bounds).
// HB-876 add. 1: the download cap was computed once from the
//   requested host — a fetch that followed a redirect internally
//   served from another host, but the requested host's limit
//   still governed. defaultFetch now reports response.url and
//   the cap is recomputed from the serving host per attempt.
// HB-876 add. 2: the failover decision still used the REQUESTED
//   host's advertised limit — a redirect onto a smaller-limit
//   host died terminally with a roomy host untried. The verdict
//   now carries the attempt's limit (the serving host's
//   advertised limit, or the caller cap) in its context, and the
//   failover decision reads that; a verdict at the caller cap
//   stays terminal, including on a resumed segment (the segment's
//   remaining allowance is not the verdict limit).
// HB-909: downloadViewOnce resolved the quoted message eagerly —
//   a failing quoted re-fetch failed a download the direct
//   message fully satisfied. The quoted message is now resolved
//   lazily, only when the direct copy yields no view-once media.
//
// Fully offline: fake SessionPort + fake fetches only.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { MediaService } from '../dist/esm/services/media.js'
import { ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

const sha256 = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())

// ---- fake SessionPort -------------------------------------------------------

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const iqResult = (content) => node('iq', { type: 'result' }, content)

const mediaConnResult = (hosts, auth = 'auth-token') =>
	iqResult([
		node(
			'media_conn',
			{ auth, ttl: '3600' },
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

const failResponse = (status) => ({
	ok: false,
	status,
	json: async () => ({}),
	arrayBuffer: async () => new ArrayBuffer(0),
	headers: headersOf({})
})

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

/**
 * A download rig for the resume tests: the first fetch reports
 * the blob's full length but its stream ends after `headBytes`;
 * the resume fetch is answered by `resumeFn`.
 */
const resumeRig = (blob, headBytes, resumeFn) => {
	let fetches = 0
	const fetch = async (url, init) => {
		fetches += 1
		if (init?.headers?.Range === undefined) {
			return streamResponse(200, { 'content-length': String(blob.length) }, [blob.subarray(0, headBytes)])
		}

		return resumeFn()
	}
	const port = new FakePort(() => mediaConnResult(['mmg.whatsapp.net']))
	const media = new MediaService(port, undefined, { fetch })
	return { media, fetches: () => fetches }
}

// ---- HB-877 add. 2: a 206 resume reply must carry a content-range --------------

test('HB-877 add. 2: a 206 resume reply without content-range is refused at the gate, not as a MAC mismatch', async () => {
	const { blob } = await makeBlob(KEY, PLAINTEXT_100)
	const { media, fetches } = resumeRig(blob, 100, () =>
		// 206 with NO content-range, and the segment is the blob's
		// HEAD (offset 0), not the requested tail at offset 100.
		streamResponse(206, { 'content-length': '22' }, [blob.subarray(0, 22)])
	)
	await assert.rejects(
		() =>
			media.downloadMedia({
				directPath: '/mms/image/abc',
				mediaType: 'image',
				mediaKey: KEY,
				fileSha256: sha256(PLAINTEXT_100),
				fileEncSha256: sha256(blob)
			}),
		hasCode('service/download-failed')
	)
	assert.equal(fetches(), 2)
})

test('HB-877 add. 2: the plaintext path refuses a headerless 206 resume the same way', async () => {
	const plain = new Uint8Array(100).map((_, i) => i)
	const hash = sha256(plain)
	const { media, fetches } = resumeRig(plain, 50, () =>
		streamResponse(206, { 'content-length': '50' }, [plain.subarray(0, 50)])
	)
	await assert.rejects(
		() => media.downloadMedia({ url: 'https://mmg.whatsapp.net/x', mediaType: 'image', fileSha256: hash, fileEncSha256: hash }),
		hasCode('service/download-failed')
	)
	assert.equal(fetches(), 2)
})

// ---- HB-877 add. 3: a restarting 200 must agree with the established total -----

test('HB-877 add. 3: a 200 answering a ranged request with a contradicting total is refused at the gate', async () => {
	const { blob } = await makeBlob(KEY, PLAINTEXT_100)
	const { media, fetches } = resumeRig(blob, 100, () =>
		// The host ignores the Range and restarts — but reports a
		// total (10) contradicting the 122 the first attempt
		// established for this same blob.
		streamResponse(200, { 'content-length': '10' }, [blob.subarray(0, 10)])
	)
	await assert.rejects(
		() =>
			media.downloadMedia({
				directPath: '/mms/image/abc',
				mediaType: 'image',
				mediaKey: KEY,
				fileSha256: sha256(PLAINTEXT_100),
				fileEncSha256: sha256(blob)
			}),
		hasCode('service/download-failed')
	)
	assert.equal(fetches(), 2)
})

test('HB-877 add. 3 control: a 200 answering a ranged request with the full body at the same total still completes', async () => {
	const { blob } = await makeBlob(KEY, PLAINTEXT_100)
	const { media } = resumeRig(blob, 100, () => streamResponse(200, { 'content-length': String(blob.length) }, [blob]))
	const out = await media.downloadMedia({
		directPath: '/mms/image/abc',
		mediaType: 'image',
		mediaKey: KEY,
		fileSha256: sha256(PLAINTEXT_100),
		fileEncSha256: sha256(blob)
	})
	assert.deepEqual(out, PLAINTEXT_100)
})

// ---- HB-877 add. 4: a 206 to a request without Range is a partial reply --------

test('HB-877 add. 4: a 206 answering a request without Range is not accepted as a complete body', async () => {
	const plain = new Uint8Array(122).map((_, i) => i % 251)
	const hash = sha256(plain)
	let fetches = 0
	const fetch = async () => {
		fetches += 1
		// The very first reply is already a 206 for a middle slice
		// of the blob — a partial body that must not come back as
		// the whole download.
		return streamResponse(206, { 'content-range': `bytes 50-99/${plain.length}`, 'content-length': '50' }, [plain.subarray(50, 100)])
	}
	const media = new MediaService(new FakePort(() => mediaConnResult(['mmg.whatsapp.net'])), undefined, { fetch })
	await assert.rejects(
		() => media.downloadMedia({ url: 'https://mmg.whatsapp.net/x', mediaType: 'image', fileSha256: hash, fileEncSha256: hash }),
		hasCode('service/download-failed')
	)
	assert.equal(fetches, 1)
})

test('HB-877 add. 4: a first-attempt 206 starting at 0 is honoured as a segment and resumed to completion', async () => {
	const plain = new Uint8Array(122).map((_, i) => i % 251)
	const hash = sha256(plain)
	let fetches = 0
	const fetch = async (url, init) => {
		fetches += 1
		if (init?.headers?.Range === undefined) {
			return streamResponse(206, { 'content-range': `bytes 0-49/${plain.length}`, 'content-length': '50' }, [plain.subarray(0, 50)])
		}

		return streamResponse(206, { 'content-range': `bytes 50-121/${plain.length}`, 'content-length': '72' }, [plain.subarray(50)])
	}
	const media = new MediaService(new FakePort(() => mediaConnResult(['mmg.whatsapp.net'])), undefined, { fetch })
	const out = await media.downloadMedia({ url: 'https://mmg.whatsapp.net/x', mediaType: 'image', fileSha256: hash, fileEncSha256: hash })
	assert.deepEqual(out, plain)
	assert.equal(fetches, 2)
})

// ---- HB-878 add. 2: a same-host http landing is a downgrade ---------------------

test('HB-878 add. 2: a fetch landing on http:// at the same host is refused as a downgrade', async () => {
	const plain = new Uint8Array(22).map((_, i) => i)
	const hash = sha256(plain)
	const fetch = async () => ({
		ok: true,
		status: 200,
		json: async () => ({}),
		arrayBuffer: async () => plain.buffer.slice(plain.byteOffset, plain.byteOffset + plain.byteLength),
		headers: headersOf({}),
		url: 'http://mmg.whatsapp.net/mms/image/abc'
	})
	const media = new MediaService(new FakePort(() => mediaConnResult(['mmg.whatsapp.net'])), undefined, { fetch })
	await assert.rejects(
		() => media.downloadMedia({ url: 'https://mmg.whatsapp.net/mms/image/abc', mediaType: 'image', fileSha256: hash, fileEncSha256: hash }),
		hasCode('service/download-failed')
	)
})

test('HB-878 add. 2 control: a fetch landing on https:// at the same host is accepted', async () => {
	const plain = new Uint8Array(22).map((_, i) => i)
	const hash = sha256(plain)
	const fetch = async () => ({
		ok: true,
		status: 200,
		json: async () => ({}),
		arrayBuffer: async () => plain.buffer.slice(plain.byteOffset, plain.byteOffset + plain.byteLength),
		headers: headersOf({}),
		url: 'https://mmg.whatsapp.net/mms/image/abc'
	})
	const media = new MediaService(new FakePort(() => mediaConnResult(['mmg.whatsapp.net'])), undefined, { fetch })
	const out = await media.downloadMedia({ url: 'https://mmg.whatsapp.net/mms/image/abc', mediaType: 'image', fileSha256: hash, fileEncSha256: hash })
	assert.deepEqual(out, plain)
})

// ---- HB-764 add. 1: a stream of empty reads must trip the timeout ---------------

/** A body whose reader resolves the same read result forever, as microtasks. */
const spinningBody = (readResult) => ({
	getReader: () => ({
		read: async () => readResult,
		cancel: async () => {}
	})
})

const spinningFetch = (readResult) => async () => ({
	ok: true,
	status: 200,
	json: async () => ({}),
	arrayBuffer: async () => new ArrayBuffer(0),
	body: spinningBody(readResult),
	headers: headersOf({})
})

test('HB-764 add. 1: an endless stream of empty chunks trips the media timeout instead of hanging', async () => {
	const media = new MediaService(new FakePort(() => mediaConnResult(['mmg.whatsapp.net'])), undefined, {
		fetch: spinningFetch({ done: false, value: new Uint8Array(0) }),
		timeoutMs: 100
	})
	await assert.rejects(
		() => media.downloadMedia({ url: 'https://mmg.whatsapp.net/x', mediaType: 'image', mediaKey: KEY }),
		hasCode('service/media-timeout')
	)
})

test('HB-764 add. 1: an endless stream of value-less reads trips the media timeout instead of hanging', async () => {
	const media = new MediaService(new FakePort(() => mediaConnResult(['mmg.whatsapp.net'])), undefined, {
		fetch: spinningFetch({ done: false, value: undefined }),
		timeoutMs: 100
	})
	await assert.rejects(
		() => media.downloadMedia({ url: 'https://mmg.whatsapp.net/x', mediaType: 'image', mediaKey: KEY }),
		hasCode('service/media-timeout')
	)
})

test('HB-764 add. 1 control: a stream that delivers a few empty chunks and then real bytes completes', async () => {
	const plain = new Uint8Array(16).map((_, i) => i)
	const hash = sha256(plain)
	let reads = 0
	const body = {
		getReader: () => ({
			read: async () => {
				reads += 1
				if (reads <= 3) {
					return { done: false, value: new Uint8Array(0) }
				}

				if (reads === 4) {
					return { done: false, value: plain }
				}

				return { done: true, value: undefined }
			},
			cancel: async () => {}
		})
	}
	const fetch = async () => ({
		ok: true,
		status: 200,
		json: async () => ({}),
		arrayBuffer: async () => new ArrayBuffer(0),
		body,
		headers: headersOf({})
	})
	const media = new MediaService(new FakePort(() => mediaConnResult(['mmg.whatsapp.net'])), undefined, { fetch, timeoutMs: 5000 })
	const out = await media.downloadMedia({ url: 'https://mmg.whatsapp.net/x', mediaType: 'image', fileSha256: hash, fileEncSha256: hash })
	assert.deepEqual(out, plain)
})

// ---- HB-900: a host that failed under the old connection is retried after refresh

/** A port whose media_conn auth rotates on every query (auth-1, auth-2, ...). */
const rotatingAuthPort = (hosts) => {
	let queries = 0
	return new FakePort(() => {
		queries += 1
		return mediaConnResult(hosts, `auth-${queries}`)
	})
}

test('HB-900: an upload that fails transiently on the only host succeeds after the refresh rotates the auth', async () => {
	const port = rotatingAuthPort(['one.example.test'])
	const seenAuth = []
	let posts = 0
	const fetch = async (url) => {
		posts += 1
		seenAuth.push(new URL(url).searchParams.get('auth'))
		return posts === 1 ? failResponse(503) : okUploadResponse('one.example.test')
	}
	const media = new MediaService(port, undefined, { fetch })
	const out = await media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image', mediaKey: KEY })
	assert.equal(out.directPath, '/mms/image/abc')
	assert.equal(posts, 2)
	assert.deepEqual(seenAuth, ['auth-1', 'auth-2'], 'the retry rode the refreshed auth, not the stale one')
})

test('HB-900: an upload rejected for stale auth on the only host succeeds after the refresh', async () => {
	const port = rotatingAuthPort(['one.example.test'])
	let posts = 0
	const fetch = async () => {
		posts += 1
		return posts === 1 ? failResponse(401) : okUploadResponse('one.example.test')
	}
	const media = new MediaService(port, undefined, { fetch })
	const out = await media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image', mediaKey: KEY })
	assert.equal(out.directPath, '/mms/image/abc')
	assert.equal(posts, 2)
})

test('HB-900: a download that fails transiently on the only host succeeds after the refresh rotates the auth', async () => {
	const { blob } = await makeBlob(KEY, PLAINTEXT_100)
	const port = rotatingAuthPort(['mmg.whatsapp.net'])
	let gets = 0
	const fetch = async () => {
		gets += 1
		if (gets === 1) {
			return failResponse(503)
		}

		return streamResponse(200, { 'content-length': String(blob.length) }, [blob])
	}
	const media = new MediaService(port, undefined, { fetch })
	const out = await media.downloadMedia({
		directPath: '/mms/image/abc',
		mediaType: 'image',
		mediaKey: KEY,
		fileSha256: sha256(PLAINTEXT_100),
		fileEncSha256: sha256(blob)
	})
	assert.deepEqual(out, PLAINTEXT_100)
	assert.equal(gets, 2)
})

test('HB-900 control: a refresh that returns the same auth does not resurrect a tried host', async () => {
	const port = new FakePort(() => mediaConnResult(['one.example.test'], 'auth-fixed'))
	let posts = 0
	const fetch = async () => {
		posts += 1
		return failResponse(503)
	}
	const media = new MediaService(port, undefined, { fetch })
	await assert.rejects(() => media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image', mediaKey: KEY }), hasCode('service/upload-failed'))
	assert.equal(posts, 1, 'nothing about the connection changed, so the one attempt stands')
})

test('HB-900 control: retries under rotating auth stay bounded by the attempt budget', async () => {
	const port = rotatingAuthPort(['one.example.test'])
	let posts = 0
	const fetch = async () => {
		posts += 1
		return failResponse(503)
	}
	const media = new MediaService(port, undefined, { fetch })
	await assert.rejects(() => media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image', mediaKey: KEY }), hasCode('service/upload-failed'))
	assert.equal(posts, 8, 'the HB-538 budget of 8 attempts still bounds the call')
})

// ---- HB-876 add. 1: the cap follows the host that actually serves ---------------

test('HB-876 add. 1: a redirect to a roomier unadvertised host is served under that host’s cap, not the requested host’s', async () => {
	const plain = new Uint8Array(100).map((_, i) => i % 251)
	const hash = sha256(plain)
	const port = new FakePort(() => mediaConnResult([{ hostname: 'small.whatsapp.net', maxContentLengthBytes: 10 }]))
	const fetch = async (url) => {
		if (url.startsWith('https://small.whatsapp.net')) {
			return {
				ok: false,
				status: 302,
				json: async () => ({}),
				arrayBuffer: async () => new ArrayBuffer(0),
				headers: headersOf({ location: 'https://big.fbcdn.net/dl/x' })
			}
		}

		return {
			ok: true,
			status: 200,
			json: async () => ({}),
			arrayBuffer: async () => plain.buffer.slice(plain.byteOffset, plain.byteOffset + plain.byteLength),
			headers: headersOf({ 'content-length': String(plain.length) }),
			url: 'https://big.fbcdn.net/dl/x'
		}
	}
	const media = new MediaService(port, undefined, { fetch })
	const out = await media.downloadMedia({ directPath: '/dl/x', mediaType: 'image', fileSha256: hash, fileEncSha256: hash })
	assert.deepEqual(out, plain)
})

test('HB-876 add. 1 control: a redirect onto a host advertising a smaller limit is charged that limit', async () => {
	const plain = new Uint8Array(100).map((_, i) => i % 251)
	const hash = sha256(plain)
	const port = new FakePort(() =>
		mediaConnResult(['roomy.whatsapp.net', { hostname: 'small.whatsapp.net', maxContentLengthBytes: 10 }])
	)
	const fetch = async (url) => {
		if (url.startsWith('https://roomy.whatsapp.net')) {
			return {
				ok: false,
				status: 302,
				json: async () => ({}),
				arrayBuffer: async () => new ArrayBuffer(0),
				headers: headersOf({ location: 'https://small.whatsapp.net/dl/x' })
			}
		}

		return {
			ok: true,
			status: 200,
			json: async () => ({}),
			arrayBuffer: async () => plain.buffer.slice(plain.byteOffset, plain.byteOffset + plain.byteLength),
			headers: headersOf({ 'content-length': String(plain.length) }),
			url: 'https://small.whatsapp.net/dl/x'
		}
	}
	const media = new MediaService(port, undefined, { fetch })
	await assert.rejects(
		() => media.downloadMedia({ directPath: '/dl/x', mediaType: 'image', fileSha256: hash, fileEncSha256: hash }),
		hasCode('service/media-too-large')
	)
})

// ---- HB-876 add. 2: the failover verdict follows the serving host ---------------

test('HB-876 add. 2: a redirect onto a smaller-limit host fails over to a roomier host instead of dying terminally', async () => {
	const plain = new Uint8Array(100).map((_, i) => i % 251)
	const hash = sha256(plain)
	const port = new FakePort(() =>
		mediaConnResult([
			'host-a.example.test',
			{ hostname: 'host-b.example.test', maxContentLengthBytes: 10 },
			'host-c.example.test'
		])
	)
	const fetched = []
	const fetch = async (url) => {
		fetched.push(new URL(url).hostname)
		if (url.startsWith('https://host-a.example.test')) {
			return {
				ok: false,
				status: 302,
				json: async () => ({}),
				arrayBuffer: async () => new ArrayBuffer(0),
				headers: headersOf({ location: 'https://host-b.example.test/direct/path' })
			}
		}

		return {
			ok: true,
			status: 200,
			json: async () => ({}),
			arrayBuffer: async () => plain.buffer.slice(plain.byteOffset, plain.byteOffset + plain.byteLength),
			headers: headersOf({ 'content-length': String(plain.length) }),
			url
		}
	}
	const media = new MediaService(port, undefined, { fetch })
	const out = await media.downloadMedia({ directPath: '/direct/path', mediaType: 'image', fileSha256: hash, fileEncSha256: hash })
	assert.deepEqual(out, plain)
	assert.ok(fetched.includes('host-c.example.test'), `the roomy host was tried (fetched=[${fetched.join(',')}])`)
})

test('HB-876 add. 2 control: an oversize verdict at the caller cap stays terminal after a redirect', async () => {
	const plain = new Uint8Array(100).map((_, i) => i % 251)
	const hash = sha256(plain)
	// Host-b advertises no limit, so the 100-byte body is charged
	// against the caller cap of 50 — no host may exceed it, so the
	// verdict must stay terminal even though host-c is untried.
	// Host-b is an advertised host (with no limit) so the redirect
	// to it is followed at all — a redirect to an unadvertised host
	// outside the allowlist is refused as download-failed, which
	// would fail over for an unrelated reason.
	const port = new FakePort(() => mediaConnResult(['host-a.example.test', 'host-b.example.test', 'host-c.example.test']))
	const fetched = []
	const fetch = async (url) => {
		fetched.push(new URL(url).hostname)
		if (url.startsWith('https://host-a.example.test')) {
			return {
				ok: false,
				status: 302,
				json: async () => ({}),
				arrayBuffer: async () => new ArrayBuffer(0),
				headers: headersOf({ location: 'https://host-b.example.test/direct/path' })
			}
		}

		return {
			ok: true,
			status: 200,
			json: async () => ({}),
			arrayBuffer: async () => plain.buffer.slice(plain.byteOffset, plain.byteOffset + plain.byteLength),
			headers: headersOf({ 'content-length': String(plain.length) }),
			url
		}
	}
	const media = new MediaService(port, undefined, { fetch, maxDownloadBytes: 50 })
	await assert.rejects(
		() => media.downloadMedia({ directPath: '/direct/path', mediaType: 'image', fileSha256: hash, fileEncSha256: hash }),
		hasCode('service/media-too-large')
	)
	assert.ok(!fetched.includes('host-c.example.test'), `no failover was attempted (fetched=[${fetched.join(',')}])`)
})

test('HB-876 add. 2: a resumed segment oversize is still charged against the caller cap, not the remaining allowance', async () => {
	const plain = new Uint8Array(100).map((_, i) => i % 251)
	const hash = sha256(plain)
	const port = new FakePort(() => mediaConnResult(['host-a.example.test', 'host-c.example.test']))
	const fetched = []
	const fetch = async (url, init) => {
		fetched.push(new URL(url).hostname)
		if (init?.headers?.Range === undefined) {
			// First attempt: the stream ends cleanly after 30 of the
			// advertised 100 bytes — truncated, so it resumes.
			return streamResponse(200, { 'content-length': '100' }, [plain.subarray(0, 30)])
		}

		// Resume: the remaining 70 bytes, which exceed the 20 bytes
		// left of the 50-byte caller cap. The verdict is charged
		// against the cap (50), not the segment allowance (20).
		return streamResponse(206, { 'content-range': 'bytes 30-99/100', 'content-length': '70' }, [plain.subarray(30)])
	}
	const media = new MediaService(port, undefined, { fetch, maxDownloadBytes: 50 })
	await assert.rejects(
		() => media.downloadMedia({ directPath: '/direct/path', mediaType: 'image', fileSha256: hash, fileEncSha256: hash }),
		hasCode('service/media-too-large')
	)
	assert.ok(!fetched.includes('host-c.example.test'), `no failover was attempted (fetched=[${fetched.join(',')}])`)
	assert.equal(fetched.length, 2, 'only the first attempt and its resume ran')
})

// ---- HB-909: the quoted message is resolved lazily ------------------------------

const VO_KEY = new Uint8Array(32).fill(7)

const voDirect = () => ({
	id: 'm1',
	chatId: 'c1',
	from: '6281281@s.whatsapp.net',
	fromMe: false,
	timestamp: 1700000000,
	content: { image: { mediaKey: VO_KEY, url: 'https://mmg.whatsapp.net/dl/x', viewOnce: true } }
})

const voStub = (id) => ({
	id,
	chatId: 'c1',
	from: '6281281@s.whatsapp.net',
	fromMe: false,
	timestamp: 1700000000,
	content: {}
})

const voGoodQuoted = () => ({
	id: 'q2',
	chatId: 'c1',
	from: '6281281@s.whatsapp.net',
	fromMe: false,
	timestamp: 1700000000,
	content: { image: { mediaKey: VO_KEY, url: 'https://mmg.whatsapp.net/dl/y', viewOnce: true } }
})

test('HB-909: a failing quoted re-fetch no longer fails a download the direct message satisfies', async () => {
	let downloadCalls = 0
	const getMessageCalls = []
	const downloader = new ViewOnceDownloader(
		async () => {
			downloadCalls += 1
			return new Uint8Array([1, 2, 3])
		},
		{
			getMessage: async (key) => {
				getMessageCalls.push(key.id)
				if (key.id === 'q1') {
					throw new Error('store boom')
				}

				return undefined
			}
		}
	)
	const result = await downloader.downloadViewOnce(voDirect(), voStub('q1'))
	assert.equal(result.data.length, 3)
	assert.equal(downloadCalls, 1)
	assert.deepEqual(getMessageCalls, [], 'the quoted message was never resolved once the direct copy sufficed')
})

test('HB-909 control: a quoted re-fetch failure still surfaces when the quoted path is actually needed', async () => {
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([1, 2, 3]), {
		getMessage: async (key) => {
			if (key.id === 'q1') {
				throw new Error('store boom')
			}

			return undefined
		}
	})
	await assert.rejects(() => downloader.downloadViewOnce(voStub('m9'), voStub('q1')), hasCode('runtime/view-once-refetch-failed'))
})

test('HB-909 control: the quoted path still downloads when the direct copy carries no view-once media', async () => {
	let downloadCalls = 0
	const downloader = new ViewOnceDownloader(
		async () => {
			downloadCalls += 1
			return new Uint8Array([4, 5, 6])
		},
		{ getMessage: async () => undefined }
	)
	const result = await downloader.downloadViewOnce(voStub('m9'), voGoodQuoted())
	assert.equal(result.data.length, 3)
	assert.equal(downloadCalls, 1)
})
