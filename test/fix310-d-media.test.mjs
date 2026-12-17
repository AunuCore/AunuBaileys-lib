// fix310-d-media.test.mjs — Batch D (3.0.10) regression tests for
// the media service upload/download paths (src/services/media.ts),
// the view-once downloader (src/services/view-once-download.ts)
// and the groups service emit (src/services/groups.ts).
//
// HB-877 add. 5: a continuation reply reporting NO total escaped
//   the knownTotal check — a short body was returned as complete
//   and failed only as a downstream hash/MAC mismatch. The
//   established total now judges every continuation reply.
// HB-877 add. 6 (+ facet T5): a 206 segment whose length
//   contradicts its own content-range was accepted as complete.
//   The range end is now validated (end < start, end >= total)
//   and the segment length must equal end - start + 1.
// HB-877 add. 7: a restart-200 whose reported total is smaller
//   than the bytes already held was accepted when knownTotal was
//   never established. The held-bytes check is no longer gated
//   on the reply being ranged or a knownTotal existing.
// HB-877 add. 8: a restart-200 with no total on EITHER attempt
//   whose body is shorter than the held prefix was returned as
//   complete. It is now treated as truncated and resumed.
// HB-878 add. 3: uploadMedia trusted the upload response's
//   url / direct_path verbatim. They are now validated with the
//   download side's discipline (https + allowlist/advertised
//   host for url; absolute path without '..' for direct_path).
// HB-683 add. 2: an upload whose hosts were ALL skipped for
//   their advertised limits failed media-too-large without ever
//   force-refreshing the (possibly stale) media connection. One
//   force-refresh + skip re-evaluation now runs first.
// HB-876 add. 3: single-attempt downloads (url / mediaHost)
//   enforced a possibly stale advertised limit and never
//   refreshed. An oversize verdict charged to an advertised
//   limit now force-refreshes once and retries.
// HB-909 add. 1: a resolveSufficient that THREW cancelled
//   downloadViewOnce before the next fallback branch ran. The
//   failure is now recorded per branch and reported only when
//   no branch yields media.
// HB-852 add. 2: participantsUpdate emitted
//   group-participants.update naming ALL jids, including ones
//   the server rejected. The event now names only applied
//   (status '200') jids, and a fully rejected batch emits none.
//
// Fully offline: fake SessionPort + fake fetches only.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { GroupsService } from '../dist/esm/services/groups.js'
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

const bufferedResponse = (status, headers, bytes) => ({
	ok: status >= 200 && status < 300,
	status,
	json: async () => ({}),
	arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
	headers: headersOf(headers)
})

const jsonUploadResponse = (payload) => {
	const body = new TextEncoder().encode(JSON.stringify(payload))
	return {
		ok: true,
		status: 200,
		json: async () => JSON.parse(new TextDecoder().decode(body)),
		arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
		headers: headersOf({})
	}
}

const KEY = new Uint8Array(32).fill(9)
const PLAIN_100 = new Uint8Array(100).map((_, i) => i % 251)
const PLAIN_60 = new Uint8Array(60).map((_, i) => (i * 3) % 251)

/** A plaintext download request (enc hash == plain hash, HB-724) for a url-branch download. */
const plainRequest = (plain) => {
	const hash = sha256(plain)
	return { url: 'https://mmg.whatsapp.net/x', mediaType: 'image', fileSha256: hash, fileEncSha256: hash }
}

/** Script a fetch by call number; `handlers[i]` answers call i+1 (the last one repeats). */
const scriptedFetch = (handlers) => {
	let fetches = 0
	const fetch = async (url, init) => {
		fetches += 1
		const handler = handlers[Math.min(fetches - 1, handlers.length - 1)]
		return handler(url, init)
	}

	return { fetch, fetches: () => fetches }
}

const mediaWithFetch = (fetch, options = {}) =>
	new MediaService(new FakePort(() => mediaConnResult(['mmg.whatsapp.net'])), undefined, { fetch, ...options })

// ---- HB-877 add. 5: a continuation reply without a total is judged by knownTotal

test('HB-877 add. 5: a no-total continuation short of the established total resumes instead of returning short', async () => {
	const { fetch, fetches } = scriptedFetch([
		// Attempt 1: total 100 established, stream ends cleanly after 50.
		() => streamResponse(200, { 'content-length': '100' }, [PLAIN_100.subarray(0, 50)]),
		// Attempt 2: 200 with NO total, 60 bytes, clean end — short
		// of the established 100, so it must resume, not return.
		() => streamResponse(200, {}, [PLAIN_100.subarray(0, 60)]),
		// Attempt 3: the full body at the established total.
		() => streamResponse(200, { 'content-length': '100' }, [PLAIN_100])
	])
	const media = mediaWithFetch(fetch)
	const out = await media.downloadMedia(plainRequest(PLAIN_100))
	assert.deepEqual(out, PLAIN_100)
	assert.equal(fetches(), 3)
})

test('HB-877 add. 5: a no-total continuation that never reaches the established total exhausts the resume budget as download-failed', async () => {
	const { fetch, fetches } = scriptedFetch([
		() => streamResponse(200, { 'content-length': '100' }, [PLAIN_100.subarray(0, 50)]),
		() => streamResponse(200, {}, [PLAIN_100.subarray(0, 60)])
	])
	const media = mediaWithFetch(fetch)
	await assert.rejects(() => media.downloadMedia(plainRequest(PLAIN_100)), hasCode('service/download-failed'))
	assert.equal(fetches(), 8, 'the resume budget is spent instead of the short body being returned')
})

// ---- HB-877 add. 6: a 206 segment must match its content-range claim ------------

test('HB-877 add. 6 (T8): a 206 segment longer than its claimed range is refused at the gate', async () => {
	const padded = new Uint8Array(50)
	padded.set(PLAIN_100.subarray(50, 60))
	const { fetch, fetches } = scriptedFetch([
		() => streamResponse(200, { 'content-length': '100' }, [PLAIN_100.subarray(0, 50)]),
		// Claims bytes 50-59 (10 bytes) but delivers 50.
		() => streamResponse(206, { 'content-range': 'bytes 50-59/100', 'content-length': '50' }, [padded])
	])
	const media = mediaWithFetch(fetch)
	await assert.rejects(() => media.downloadMedia(plainRequest(PLAIN_100)), hasCode('service/download-failed'))
	assert.equal(fetches(), 2)
})

test('HB-877 add. 6 control (T8c): a 206 segment matching its claimed range completes the download', async () => {
	const { fetch, fetches } = scriptedFetch([
		() => streamResponse(200, { 'content-length': '100' }, [PLAIN_100.subarray(0, 50)]),
		() => streamResponse(206, { 'content-range': 'bytes 50-99/100', 'content-length': '50' }, [PLAIN_100.subarray(50)])
	])
	const media = mediaWithFetch(fetch)
	const out = await media.downloadMedia(plainRequest(PLAIN_100))
	assert.deepEqual(out, PLAIN_100)
	assert.equal(fetches(), 2)
})

test('HB-877 add. 6 control (T8d): a conforming short 206 segment resumes to completion', async () => {
	const { fetch, fetches } = scriptedFetch([
		() => streamResponse(200, { 'content-length': '100' }, [PLAIN_100.subarray(0, 50)]),
		() => streamResponse(206, { 'content-range': 'bytes 50-59/100', 'content-length': '10' }, [PLAIN_100.subarray(50, 60)]),
		() => streamResponse(206, { 'content-range': 'bytes 60-99/100', 'content-length': '40' }, [PLAIN_100.subarray(60)])
	])
	const media = mediaWithFetch(fetch)
	const out = await media.downloadMedia(plainRequest(PLAIN_100))
	assert.deepEqual(out, PLAIN_100)
	assert.equal(fetches(), 3)
})

test('HB-877 add. 6 facet T5: a 206 segment shorter than its claim, with an end at/past its total, is refused at the gate', async () => {
	const { fetch, fetches } = scriptedFetch([
		// Attempt 1: total 60 established, 50 bytes held.
		() => streamResponse(200, { 'content-length': '60' }, [PLAIN_60.subarray(0, 50)]),
		// Claims bytes 50-99 of a 60-byte blob (end >= total) and
		// delivers only 10 bytes — the accumulated 60 would agree
		// with the total, so only the range validation refuses it.
		() => streamResponse(206, { 'content-range': 'bytes 50-99/60', 'content-length': '10' }, [new Uint8Array(10)])
	])
	const media = mediaWithFetch(fetch)
	await assert.rejects(() => media.downloadMedia(plainRequest(PLAIN_60)), hasCode('service/download-failed'))
	assert.equal(fetches(), 2)
})

test('HB-877 add. 6: a 206 range whose end precedes its start is refused at the gate', async () => {
	const { fetch, fetches } = scriptedFetch([
		() => streamResponse(200, { 'content-length': '100' }, [PLAIN_100.subarray(0, 50)]),
		() => streamResponse(206, { 'content-range': 'bytes 50-40/100', 'content-length': '10' }, [PLAIN_100.subarray(50, 60)])
	])
	const media = mediaWithFetch(fetch)
	await assert.rejects(() => media.downloadMedia(plainRequest(PLAIN_100)), hasCode('service/download-failed'))
	assert.equal(fetches(), 2)
})

// ---- HB-877 add. 7: a restart total below the held bytes is refused --------------

test('HB-877 add. 7 (T9): a restart-200 totalling fewer bytes than held is refused when no total was ever established', async () => {
	const { fetch, fetches } = scriptedFetch([
		// Attempt 1: NO content-length, stream cut after 50 bytes.
		() => streamResponse(200, {}, [PLAIN_100.subarray(0, 50)], true),
		// Attempt 2: a restart reporting a total of 30 — fewer than
		// the 50 bytes already held from the same blob.
		() => streamResponse(200, { 'content-length': '30' }, [new Uint8Array(30)])
	])
	const media = mediaWithFetch(fetch)
	await assert.rejects(() => media.downloadMedia(plainRequest(PLAIN_100)), hasCode('service/download-failed'))
	assert.equal(fetches(), 2)
})

test('HB-877 add. 7 control (T9c): a restart-200 with the full body at a sane total completes', async () => {
	const { fetch, fetches } = scriptedFetch([
		() => streamResponse(200, {}, [PLAIN_100.subarray(0, 50)], true),
		() => streamResponse(200, { 'content-length': '100' }, [PLAIN_100])
	])
	const media = mediaWithFetch(fetch)
	const out = await media.downloadMedia(plainRequest(PLAIN_100))
	assert.deepEqual(out, PLAIN_100)
	assert.equal(fetches(), 2)
})

// ---- HB-877 add. 8: a no-total restart shorter than the held prefix resumes -----

test('HB-877 add. 8 (T-N1): a restart-200 without any total, shorter than the held prefix, resumes instead of returning short', async () => {
	const { fetch, fetches } = scriptedFetch([
		// Attempt 1: no total anywhere, stream cut after 50 bytes.
		() => streamResponse(200, {}, [PLAIN_100.subarray(0, 50)], true),
		// Attempt 2: no total again, a clean 30-byte body — shorter
		// than the 50 held, so it cannot be the complete blob.
		() => streamResponse(200, {}, [PLAIN_100.subarray(0, 30)]),
		// Attempt 3: the full body, still without a total.
		() => streamResponse(200, {}, [PLAIN_100])
	])
	const media = mediaWithFetch(fetch)
	const out = await media.downloadMedia(plainRequest(PLAIN_100))
	assert.deepEqual(out, PLAIN_100)
	assert.equal(fetches(), 3)
})

test('HB-877 add. 8 control (T-N1c): a no-total restart carrying the full body completes at once', async () => {
	const { fetch, fetches } = scriptedFetch([
		() => streamResponse(200, {}, [PLAIN_100.subarray(0, 50)], true),
		() => streamResponse(200, {}, [PLAIN_100])
	])
	const media = mediaWithFetch(fetch)
	const out = await media.downloadMedia(plainRequest(PLAIN_100))
	assert.deepEqual(out, PLAIN_100)
	assert.equal(fetches(), 2)
})

// ---- HB-878 add. 3: upload response locators are validated -----------------------

const uploadWithPayload = (payload) => {
	const port = new FakePort(() => mediaConnResult(['up.example.test']))
	let fetches = 0
	const fetch = async () => {
		fetches += 1
		return jsonUploadResponse(payload)
	}

	return { media: new MediaService(port, undefined, { fetch }), fetches: () => fetches }
}

test('HB-878 add. 3 (P1): an upload response url on a foreign host is never embedded', async () => {
	// Batch 3.0.27 (HB-878 add.27): the foreign-host url is dropped
	// and rebuilt on the upload host from the valid direct_path;
	// the foreign locator never reaches the returned pair, and a
	// foreign url with no valid companion stays invalid-response.
	const { media, fetches } = uploadWithPayload({ direct_path: '/dl/ok', url: 'https://evil.example.test/harvest' })
	const out = await media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image', mediaKey: KEY })
	assert.equal(out.url, 'https://up.example.test/dl/ok')
	assert.equal(out.directPath, '/dl/ok')
	assert.equal(fetches(), 1, 'the response is judged once, not retried across hosts')
	const orphan = uploadWithPayload({ url: 'https://evil.example.test/harvest' })
	await assert.rejects(() => orphan.media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image', mediaKey: KEY }), hasCode('service/invalid-response'))
})

test('HB-878 add. 3 (P2): an upload response url downgraded to http is never embedded', async () => {
	const { media } = uploadWithPayload({ direct_path: '/dl/ok', url: 'http://mmg.whatsapp.net/dl/ok' })
	const out = await media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image', mediaKey: KEY })
	assert.equal(out.url, 'https://up.example.test/dl/ok')
	assert.equal(out.directPath, '/dl/ok')
})

test('HB-878 add. 3 (P3): an upload response direct_path without a leading slash is refused', async () => {
	const { media } = uploadWithPayload({ direct_path: 'mms/image/abc' })
	await assert.rejects(() => media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image', mediaKey: KEY }), hasCode('service/invalid-response'))
})

test('HB-878 add. 3: an upload response direct_path with a parent segment is refused', async () => {
	const { media } = uploadWithPayload({ direct_path: '/mms/../secret' })
	await assert.rejects(() => media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image', mediaKey: KEY }), hasCode('service/invalid-response'))
})

test('HB-878 add. 3 control (C1): an upload response url on an allowlisted host is accepted verbatim', async () => {
	const { media } = uploadWithPayload({ direct_path: '/dl/ok', url: 'https://mmg.whatsapp.net/dl/ok' })
	const out = await media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image', mediaKey: KEY })
	assert.equal(out.directPath, '/dl/ok')
	assert.equal(out.url, 'https://mmg.whatsapp.net/dl/ok')
})

test('HB-878 add. 3 control (C2): an upload response url on the serving host is accepted', async () => {
	const { media } = uploadWithPayload({ direct_path: '/dl/ok', url: 'https://up.example.test/dl/ok' })
	const out = await media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image', mediaKey: KEY })
	assert.equal(out.url, 'https://up.example.test/dl/ok')
})

test('HB-878 add. 3 control: an upload response with only a well-formed direct_path builds its url from the serving host', async () => {
	const { media } = uploadWithPayload({ direct_path: '/dl/ok' })
	const out = await media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image', mediaKey: KEY })
	assert.equal(out.url, 'https://up.example.test/dl/ok')
})

// ---- HB-683 add. 2: the all-skipped upload force-refreshes once ------------------

test('HB-683 add. 2 (K1): an all-skipped upload force-refreshes and succeeds against the fresh advertisement', async () => {
	let queries = 0
	const port = new FakePort(() => {
		queries += 1
		return queries === 1
			? mediaConnResult([{ hostname: 'host.example.test', maxContentLengthBytes: 10 }], 'auth-1')
			: mediaConnResult([{ hostname: 'host.example.test', maxContentLengthBytes: 1024 * 1024 }], 'auth-2')
	})
	let fetches = 0
	const fetch = async () => {
		fetches += 1
		return jsonUploadResponse({ direct_path: '/dp', url: 'https://host.example.test/dp' })
	}
	const media = new MediaService(port, undefined, { fetch })
	const out = await media.uploadMedia(new Uint8Array(100).fill(7), { mediaType: 'image', mediaKey: KEY })
	assert.equal(out.directPath, '/dp')
	assert.equal(queries, 2, 'the initial fetch plus exactly one force-refresh')
	assert.equal(fetches, 1)
})

test('HB-683 add. 2: an all-skipped upload still fails media-too-large when the refreshed advertisement is also too small', async () => {
	let queries = 0
	const port = new FakePort(() => {
		queries += 1
		return mediaConnResult([{ hostname: 'host.example.test', maxContentLengthBytes: 10 }], `auth-${queries}`)
	})
	let fetches = 0
	const fetch = async () => {
		fetches += 1
		return jsonUploadResponse({ direct_path: '/dp' })
	}
	const media = new MediaService(port, undefined, { fetch })
	await assert.rejects(() => media.uploadMedia(new Uint8Array(100).fill(7), { mediaType: 'image', mediaKey: KEY }), hasCode('service/media-too-large'))
	assert.equal(queries, 2, 'exactly one force-refresh was spent before giving up')
	assert.equal(fetches, 0, 'no byte was ever sent')
})

test('HB-683 add. 2 control (K1c): a real host failure still force-refreshes through the attempt path', async () => {
	let queries = 0
	const port = new FakePort(() => {
		queries += 1
		return mediaConnResult(['host.example.test'], 'auth-fixed')
	})
	let fetches = 0
	const fetch = async () => {
		fetches += 1
		return { ok: false, status: 500, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0), headers: headersOf({}) }
	}
	const media = new MediaService(port, undefined, { fetch })
	await assert.rejects(() => media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image', mediaKey: KEY }), hasCode('service/upload-failed'))
	assert.equal(fetches, 1)
	assert.equal(queries, 2, 'the failed attempt spent its refresh as before')
})

// ---- HB-876 add. 3: single-attempt downloads refresh a stale advertised limit ---

/** A port advertising limit 10 on the first query and 1 MiB afterwards, for host mmg.whatsapp.net. */
const staleLimitPort = () => {
	let queries = 0
	const port = new FakePort(() => {
		queries += 1
		return queries === 1
			? mediaConnResult([{ hostname: 'mmg.whatsapp.net', maxContentLengthBytes: 10 }])
			: mediaConnResult([{ hostname: 'mmg.whatsapp.net', maxContentLengthBytes: 1024 * 1024 }])
	})

	return { port, queries: () => queries }
}

test('HB-876 add. 3 (K1): a url-branch oversize verdict on a stale advertised limit force-refreshes and retries', async () => {
	const { port, queries } = staleLimitPort()
	let fetches = 0
	const fetch = async () => {
		fetches += 1
		return bufferedResponse(200, { 'content-length': '100' }, PLAIN_100)
	}
	const media = new MediaService(port, undefined, { fetch })
	await media.refreshMediaConn()
	assert.equal(queries(), 1, 'the cache is seeded from the stale advertisement')
	const out = await media.downloadMedia(plainRequest(PLAIN_100))
	assert.deepEqual(out, PLAIN_100)
	assert.equal(queries(), 2, 'the verdict spent exactly one force-refresh')
	assert.equal(fetches, 2)
})

test('HB-876 add. 3 (K1d): a mediaHost-branch oversize verdict on a stale advertised limit force-refreshes and retries', async () => {
	const { port, queries } = staleLimitPort()
	let fetches = 0
	const fetch = async () => {
		fetches += 1
		return bufferedResponse(200, { 'content-length': '100' }, PLAIN_100)
	}
	const media = new MediaService(port, undefined, { fetch })
	await media.refreshMediaConn()
	const hash = sha256(PLAIN_100)
	const out = await media.downloadMedia({
		directPath: '/dl/x',
		mediaHost: 'mmg.whatsapp.net',
		mediaType: 'image',
		fileSha256: hash,
		fileEncSha256: hash
	})
	assert.deepEqual(out, PLAIN_100)
	assert.equal(queries(), 2)
	assert.equal(fetches, 2)
})

test('HB-876 add. 3 control: an oversize verdict at the caller cap stays terminal — no refresh is spent', async () => {
	let queries = 0
	const port = new FakePort(() => {
		queries += 1
		return mediaConnResult(['mmg.whatsapp.net'])
	})
	let fetches = 0
	const fetch = async () => {
		fetches += 1
		return bufferedResponse(200, { 'content-length': '100' }, PLAIN_100)
	}
	const media = new MediaService(port, undefined, { fetch, maxDownloadBytes: 50 })
	await media.refreshMediaConn()
	await assert.rejects(() => media.downloadMedia(plainRequest(PLAIN_100)), hasCode('service/media-too-large'))
	assert.equal(queries, 1, 'no host may exceed the caller cap, so no refresh was attempted')
	assert.equal(fetches, 1)
})

test('HB-876 add. 3 control (K1b): a url-branch download with no cached connection succeeds without any media_conn query', async () => {
	const port = new FakePort(() => mediaConnResult(['mmg.whatsapp.net']))
	const fetch = async () => bufferedResponse(200, { 'content-length': '100' }, PLAIN_100)
	const media = new MediaService(port, undefined, { fetch })
	const out = await media.downloadMedia(plainRequest(PLAIN_100))
	assert.deepEqual(out, PLAIN_100)
	assert.equal(port.queries.length, 0)
})

// ---- HB-909 add. 1: a throwing resolveSufficient no longer cancels the fallbacks -

const VO_KEY = new Uint8Array(32).fill(7)

const voStub = (id) => ({
	id,
	chatId: 'c1',
	from: '6281281@s.whatsapp.net',
	fromMe: false,
	timestamp: 1700000000,
	content: {}
})

const voIntact = (id) => ({
	id,
	chatId: 'c1',
	from: '6281281@s.whatsapp.net',
	fromMe: false,
	timestamp: 1700000000,
	content: { image: { mediaKey: VO_KEY, url: 'https://mmg.whatsapp.net/dl/x', viewOnce: true } }
})

test('HB-909 add. 1 (B1): a direct re-fetch that throws no longer kills a download the quoted message satisfies', async () => {
	let downloads = 0
	const downloader = new ViewOnceDownloader(
		async () => {
			downloads += 1
			return new Uint8Array([1, 2, 3])
		},
		{
			getMessage: async (key) => {
				if (key.id === 'm1') {
					throw new Error('store boom')
				}

				return undefined
			}
		}
	)
	const result = await downloader.downloadViewOnce(voStub('m1'), voIntact('q1'))
	assert.equal(result.data.length, 3)
	assert.equal(downloads, 1)
})

test('HB-909 add. 1 control (B1c): with a non-throwing re-fetch the quoted path downloads as before', async () => {
	let downloads = 0
	const downloader = new ViewOnceDownloader(
		async () => {
			downloads += 1
			return new Uint8Array([1, 2, 3])
		},
		{ getMessage: async () => undefined }
	)
	const result = await downloader.downloadViewOnce(voStub('m1'), voIntact('q1'))
	assert.equal(result.data.length, 3)
	assert.equal(downloads, 1)
})

test('HB-909 add. 1 (B2): a quoted re-fetch that throws no longer kills the recent-store recovery of the direct message', async () => {
	let downloads = 0
	const downloader = new ViewOnceDownloader(
		async () => {
			downloads += 1
			return new Uint8Array([1, 2, 3])
		},
		{
			getMessage: async (key) => {
				if (key.id === 'q1') {
					throw new Error('store boom')
				}

				return undefined
			}
		}
	)
	downloader.onPlaceholderResend(voIntact('m1'))
	const result = await downloader.downloadViewOnce(voStub('m1'), voStub('q1'))
	assert.equal(result.data.length, 3)
	assert.equal(downloads, 1)
})

test('HB-909 add. 1 control (B2c): with a non-throwing re-fetch the recent-store recovery works as before', async () => {
	let downloads = 0
	const downloader = new ViewOnceDownloader(
		async () => {
			downloads += 1
			return new Uint8Array([1, 2, 3])
		},
		{ getMessage: async () => undefined }
	)
	downloader.onPlaceholderResend(voIntact('m1'))
	const result = await downloader.downloadViewOnce(voStub('m1'), voStub('q1'))
	assert.equal(result.data.length, 3)
	assert.equal(downloads, 1)
})

test('HB-909 add. 1: when no branch yields media, the recorded re-fetch failure is the reported verdict', async () => {
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([1, 2, 3]), {
		getMessage: async (key) => {
			if (key.id === 'm1') {
				throw new Error('store boom')
			}

			return undefined
		}
	})
	await assert.rejects(() => downloader.downloadViewOnce(voStub('m1'), voStub('q1')), hasCode('runtime/view-once-refetch-failed'))
})

// ---- HB-852 add. 2: the participants event names only applied jids ---------------

const GID = '12345@g.us'
const JID_A = '628111@s.whatsapp.net'
const JID_B = '628222@s.whatsapp.net'

const groupsWithResponder = (responder) => {
	const port = new FakePort(responder)
	const bus = new TypedBus()
	const events = []
	bus.on('group-participants.update', (payload) => events.push(payload))
	return { port, events, groups: new GroupsService(port, bus) }
}

test('HB-852 add. 2 (T1): a participant the server rejected is in the outcomes but not in the update event', async () => {
	const { events, groups } = groupsWithResponder(() =>
		iqResult([node('add', {}, [node('participant', { jid: JID_A }), node('participant', { jid: JID_B, error: '403' })])])
	)
	const outcomes = await groups.participantsUpdate(GID, [JID_A, JID_B], 'add')
	assert.deepEqual(outcomes, [
		{ jid: JID_A, status: '200' },
		{ jid: JID_B, status: '403' }
	])
	assert.deepEqual(events, [{ id: GID, participants: [JID_A], action: 'add' }])
	groups.dispose()
})

test('HB-852 add. 2 (T1b): a batch the server rejected outright emits no update event at all', async () => {
	const { events, groups } = groupsWithResponder(() =>
		iqResult([node('remove', {}, [node('participant', { jid: JID_A, error: '404' })])])
	)
	const outcomes = await groups.participantsUpdate(GID, [JID_A], 'remove')
	assert.deepEqual(outcomes, [{ jid: JID_A, status: '404' }])
	assert.deepEqual(events, [], 'the server applied nothing, so no roster change may be claimed')
	groups.dispose()
})

test('HB-852 add. 2 control (T0): a fully applied batch still emits every participant', async () => {
	const { events, groups } = groupsWithResponder(() =>
		iqResult([node('add', {}, [node('participant', { jid: JID_A }), node('participant', { jid: JID_B })])])
	)
	const outcomes = await groups.participantsUpdate(GID, [JID_A, JID_B], 'add')
	assert.deepEqual(outcomes, [
		{ jid: JID_A, status: '200' },
		{ jid: JID_B, status: '200' }
	])
	assert.deepEqual(events, [{ id: GID, participants: [JID_A, JID_B], action: 'add' }])
	groups.dispose()
})
