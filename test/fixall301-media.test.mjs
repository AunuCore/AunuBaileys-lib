// Fix-All 3.0.1 regression tests for the media service:
// HB-546 (upload ignores the per-host maxContentLengthBytes),
// HB-552 (downloadMedia has no host failover),
// HB-530 addendum facet 2 (fetchWithTimeout awaits the fetch promise
// without racing it against the abort), and D-1475-B (the new
// inspectMediaDownload readiness classifier). Fully offline — a
// scriptable fake SessionPort and fake fetches only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MediaService } from '../dist/esm/services/media.js'
import { inspectMediaDownload } from '../dist/esm/services/media-inspect.js'

// ---- fake SessionPort -------------------------------------------------------

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const iqResult = (content) => node('iq', { type: 'result' }, content)

/** hosts: strings, or { hostname, maxContentLengthBytes } entries. */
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

	mediaConnQueries() {
		return this.queries.filter((queriedNode) => queriedNode.content?.[0]?.tag === 'media_conn').length
	}
}

const okUploadResponse = (host) => {
	// HB-638: the upload path reads the body bounded and JSON.parses
	// it, so the fake must carry the JSON bytes through arrayBuffer.
	const body = new TextEncoder().encode(JSON.stringify({ direct_path: '/mms/image/abc', url: `https://${host}/mms/image/abc` }))
	return {
		ok: true,
		status: 200,
		json: async () => JSON.parse(new TextDecoder().decode(body)),
		arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)
	}
}

const deadResponse = () => ({
	ok: false,
	status: 503,
	json: async () => ({}),
	arrayBuffer: async () => new ArrayBuffer(0)
})

/** Race a promise against a wall clock so a hanging call fails the test instead of hanging the suite. */
const settleWithin = async (promise, ms) => {
	let timer
	const wall = new Promise((resolve) => {
		timer = setTimeout(() => resolve({ settled: false }), ms)
	})
	const tracked = promise.then(
		(value) => ({ settled: true, value }),
		(error) => ({ settled: true, error })
	)
	const result = await Promise.race([tracked, wall])
	clearTimeout(timer)
	return result
}

/** Produce a valid encrypted blob + key by uploading through a throwaway service. */
const makeBlob = async () => {
	const port = new FakePort(() => mediaConnResult(['seed.example.test']))
	let stored = null
	const fetch = async (url, init) => {
		stored = new Uint8Array(init.body)
		return okUploadResponse('seed.example.test')
	}
	const media = new MediaService(port, undefined, { fetch })
	const plaintext = new TextEncoder().encode('hello media world')
	const uploaded = await media.uploadMedia(plaintext, { mediaType: 'image' })
	return { plaintext, mediaKey: uploaded.mediaKey, blob: stored }
}

// ---- HB-546: upload honours the per-host maxContentLengthBytes ----------------

test('HB-546: upload over every host limit fails service/media-too-large without sending a byte', async () => {
	const port = new FakePort(() =>
		mediaConnResult([
			{ hostname: 'small1.example.test', maxContentLengthBytes: 10 },
			{ hostname: 'small2.example.test', maxContentLengthBytes: 10 },
			{ hostname: 'small3.example.test', maxContentLengthBytes: 10 }
		])
	)
	let fetchCalls = 0
	let bytesSent = 0
	const fakeFetch = async (url, init) => {
		fetchCalls += 1
		bytesSent += init.body?.byteLength ?? 0
		return okUploadResponse(new URL(url).hostname)
	}
	const media = new MediaService(port, undefined, { fetch: fakeFetch })
	await assert.rejects(
		() => media.uploadMedia(new Uint8Array(100).fill(7), { mediaType: 'image' }),
		(err) => err.code === 'service/media-too-large'
	)
	assert.equal(fetchCalls, 0, 'no host may be sent a payload it advertised it will reject')
	assert.equal(bytesSent, 0)
})

test('HB-546: an over-limit host is skipped and the upload lands on a host that accepts the size', async () => {
	const port = new FakePort(() =>
		mediaConnResult([
			{ hostname: 'small.example.test', maxContentLengthBytes: 10 },
			{ hostname: 'roomy.example.test', maxContentLengthBytes: 1_000_000 }
		])
	)
	const tried = []
	const fakeFetch = async (url) => {
		const host = new URL(url).hostname
		tried.push(host)
		return okUploadResponse(host)
	}
	const media = new MediaService(port, undefined, { fetch: fakeFetch })
	const uploaded = await media.uploadMedia(new Uint8Array(100).fill(7), { mediaType: 'image' })
	assert.equal(uploaded.directPath, '/mms/image/abc')
	assert.deepEqual(tried, ['roomy.example.test'], 'the over-limit host must be skipped, not attempted')
})

test('HB-546 control: an upload within every advertised limit still succeeds in one attempt', async () => {
	const port = new FakePort(() => mediaConnResult([{ hostname: 'roomy.example.test', maxContentLengthBytes: 1_000_000 }]))
	let fetchCalls = 0
	const fakeFetch = async (url) => {
		fetchCalls += 1
		return okUploadResponse(new URL(url).hostname)
	}
	const media = new MediaService(port, undefined, { fetch: fakeFetch })
	const uploaded = await media.uploadMedia(new TextEncoder().encode('hello media world'), { mediaType: 'image' })
	assert.equal(uploaded.directPath, '/mms/image/abc')
	assert.equal(fetchCalls, 1)
})

// ---- HB-552: download host failover --------------------------------------------

test('HB-552: download fails over from a dead conn host to the live one', async () => {
	const { plaintext, mediaKey, blob } = await makeBlob()
	const port = new FakePort(() => mediaConnResult(['dead.example.test', 'live.example.test']))
	const getHosts = []
	const fakeFetch = async (url, init) => {
		const host = new URL(url).hostname
		getHosts.push(host)
		if (host === 'dead.example.test') {
			return deadResponse()
		}

		return {
			ok: true,
			status: 200,
			json: async () => ({}),
			arrayBuffer: async () => blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength)
		}
	}
	const media = new MediaService(port, undefined, { fetch: fakeFetch })
	const downloaded = await media.downloadMedia({ directPath: '/mms/image/abc', mediaKey, mediaType: 'image' })
	assert.deepEqual(new Uint8Array(downloaded), plaintext)
	assert.deepEqual(getHosts, ['dead.example.test', 'live.example.test'])
	assert.ok(port.mediaConnQueries() >= 2, 'a failed host must force-refresh the media conn before the next attempt')
})

test('HB-552: download throws service/download-failed only after every conn host failed', async () => {
	const { mediaKey } = await makeBlob()
	const port = new FakePort(() => mediaConnResult(['dead1.example.test', 'dead2.example.test']))
	const getHosts = []
	const fakeFetch = async (url) => {
		getHosts.push(new URL(url).hostname)
		return deadResponse()
	}
	const media = new MediaService(port, undefined, { fetch: fakeFetch })
	await assert.rejects(
		() => media.downloadMedia({ directPath: '/mms/image/abc', mediaKey, mediaType: 'image' }),
		(err) => err.code === 'service/download-failed'
	)
	assert.deepEqual(getHosts, ['dead1.example.test', 'dead2.example.test'])
})

test('HB-552: a stale cached conn is refreshed on the download path', async () => {
	const { plaintext, mediaKey, blob } = await makeBlob()
	let clock = 1_000_000
	let connHosts = ['dead.example.test']
	const port = new FakePort(() => mediaConnResult(connHosts, '1'))
	const fakeFetch = async (url) => {
		const host = new URL(url).hostname
		if (host === 'dead.example.test') {
			return deadResponse()
		}

		return {
			ok: true,
			status: 200,
			json: async () => ({}),
			arrayBuffer: async () => blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength)
		}
	}
	const media = new MediaService(port, undefined, { fetch: fakeFetch, now: () => clock })
	await media.refreshMediaConn(false)
	assert.equal(port.mediaConnQueries(), 1)
	// The cached conn goes stale; the server now advertises a live host.
	clock += 5_000
	connHosts = ['live.example.test']
	const downloaded = await media.downloadMedia({ directPath: '/mms/image/abc', mediaKey, mediaType: 'image' })
	assert.deepEqual(new Uint8Array(downloaded), plaintext)
	assert.ok(port.mediaConnQueries() >= 2, 'download must refresh a stale media conn instead of using the dead cached host')
})

test('HB-552 boundary: a caller-supplied url stays a single attempt', async () => {
	const { mediaKey } = await makeBlob()
	const port = new FakePort(() => mediaConnResult(['dead.example.test', 'live.example.test']))
	let fetchCalls = 0
	const fakeFetch = async () => {
		fetchCalls += 1
		return deadResponse()
	}
	const media = new MediaService(port, undefined, { fetch: fakeFetch })
	await assert.rejects(
		() => media.downloadMedia({ url: 'https://mmg.whatsapp.net/mms/image/abc', mediaKey, mediaType: 'image' }),
		(err) => err.code === 'service/download-failed'
	)
	assert.equal(fetchCalls, 1, 'the url branch is a documented single attempt')
})

// ---- HB-530 addendum facet 2: the fetch promise itself is raced -----------------

/** A fetch that ignores its AbortSignal and never settles. */
const deafFetch = () => new Promise(() => {})

test('HB-530 facet 2: a signal-deaf download fetch still times out with service/media-timeout', async () => {
	const port = new FakePort()
	const media = new MediaService(port, undefined, { fetch: deafFetch, timeoutMs: 50 })
	const outcome = await settleWithin(
		media.downloadMedia({ url: 'https://mmg.whatsapp.net/mms/image/abc', mediaKey: new Uint8Array(32).fill(9), mediaType: 'image' }),
		1500
	)
	assert.equal(outcome.settled, true, 'download must settle even when the fetch ignores the abort signal')
	assert.equal(outcome.error?.code, 'service/media-timeout')
})

test('HB-530 facet 2: a signal-deaf upload fetch still times out with service/media-timeout', async () => {
	const port = new FakePort(() => mediaConnResult(['media.example.test']))
	const media = new MediaService(port, undefined, { fetch: deafFetch, timeoutMs: 50 })
	const outcome = await settleWithin(media.uploadMedia(new TextEncoder().encode('hello media world'), { mediaType: 'image' }), 1500)
	assert.equal(outcome.settled, true, 'upload must settle even when the fetch ignores the abort signal')
	assert.equal(outcome.error?.code, 'service/media-timeout')
})

test('HB-530 facet 2: a fetch rejecting after losing the timeout race leaves no orphan rejection', async () => {
	const orphans = []
	const onOrphan = (reason) => orphans.push(reason)
	process.on('unhandledRejection', onOrphan)
	try {
		const lateFetch = () =>
			new Promise((resolve, reject) => {
				setTimeout(() => reject(new Error('late fetch failure')), 150)
			})
		const port = new FakePort()
		const media = new MediaService(port, undefined, { fetch: lateFetch, timeoutMs: 50 })
		const outcome = await settleWithin(
			media.downloadMedia({ url: 'https://mmg.whatsapp.net/mms/image/abc', mediaKey: new Uint8Array(32).fill(9), mediaType: 'image' }),
			1500
		)
		assert.equal(outcome.settled, true)
		assert.equal(outcome.error?.code, 'service/media-timeout')
		// Let the losing fetch reject; its rejection must be swallowed by the race.
		await new Promise((resolve) => setTimeout(resolve, 300))
		assert.deepEqual(orphans, [])
	} finally {
		process.removeListener('unhandledRejection', onOrphan)
	}
})

// ---- D-1475-B: inspectMediaDownload ----------------------------------------------

const KEY = new Uint8Array(32).fill(3)
// HB-982 add. 107: complete media carries its 32-byte digest.
const SHA = new Uint8Array(32).fill(5)
const readyImage = { mediaKey: KEY, directPath: '/mms/image/abc', url: 'https://mmg.whatsapp.net/mms/image/abc', mimetype: 'image/jpeg', fileSha256: SHA }

test('D-1475-B: a bare media message with key and path is ready', () => {
	const result = inspectMediaDownload({ imageMessage: readyImage })
	assert.equal(result.status, 'ready')
	assert.equal(result.mediaType, 'image')
	assert.equal(result.viewOnce, false)
	// HB-1004 add. 8/17: byte fields are copied into the result,
	// so equality is by value, not reference.
	assert.deepEqual(result.media?.mediaKey, KEY)
	assert.equal(result.media?.directPath, '/mms/image/abc')
})

test('D-1475-B: wrappers unwrap to the inner media (view-once, ephemeral, document-with-caption)', () => {
	const viewOnce = inspectMediaDownload({ viewOnceMessageV2: { message: { imageMessage: readyImage } } })
	assert.equal(viewOnce.status, 'ready')
	assert.equal(viewOnce.mediaType, 'image')
	assert.equal(viewOnce.viewOnce, true)
	assert.deepEqual(viewOnce.wrappers, ['viewOnceMessageV2'])

	const nested = inspectMediaDownload({
		ephemeralMessage: { message: { documentWithCaptionMessage: { message: { documentMessage: { mediaKey: KEY, directPath: '/mms/document/x', mimetype: 'application/pdf', fileSha256: SHA } } } } }
	})
	assert.equal(nested.status, 'ready')
	assert.equal(nested.mediaType, 'document')
	assert.deepEqual(nested.wrappers, ['ephemeralMessage', 'documentWithCaptionMessage'])
})

test('D-1475-B: deviceSent, edited and associated-child wrappers unwrap too', () => {
	const result = inspectMediaDownload({
		deviceSentMessage: { message: { associatedChildMessage: { message: { editedMessage: { message: { videoMessage: { mediaKey: KEY, url: 'https://mmg.whatsapp.net/mms/video/y', fileSha256: SHA } } } } } } }
	})
	assert.equal(result.status, 'ready')
	assert.equal(result.mediaType, 'video')
	assert.deepEqual(result.wrappers, ['deviceSentMessage', 'associatedChildMessage', 'editedMessage'])
})

test('D-1475-B: view-once without an inner message, media or key is unavailable', () => {
	const empty = inspectMediaDownload({ viewOnceMessage: { message: {} } })
	assert.equal(empty.status, 'unavailable')
	assert.equal(empty.viewOnce, true)

	const noKey = inspectMediaDownload({ viewOnceMessage: { message: { imageMessage: { directPath: '/mms/image/abc' } } } })
	assert.equal(noKey.status, 'unavailable')
	assert.equal(noKey.reason, 'missing-media-key')

	const noPath = inspectMediaDownload({ imageMessage: { mediaKey: KEY } })
	assert.equal(noPath.status, 'unavailable')
	assert.equal(noPath.reason, 'missing-media-location')
})

test('D-1475-B: unavailable stubs are detected from messageStubParameters', () => {
	const viewOnceStub = inspectMediaDownload({ messageStubParameters: ['View once unavailable'] })
	assert.equal(viewOnceStub.status, 'unavailable')
	assert.equal(viewOnceStub.reason, 'view-once-unavailable')

	const absent = inspectMediaDownload({ messageStubType: 0, messageStubParameters: ['message absent from node'] })
	assert.equal(absent.status, 'unavailable')
	assert.equal(absent.reason, 'message-absent')

	const wrappedStub = inspectMediaDownload({ ephemeralMessage: { message: { messageStubParameters: ['view_once_unavailable'] } } })
	assert.equal(wrappedStub.status, 'unavailable')
	assert.equal(wrappedStub.reason, 'view-once-unavailable')
})

test('D-1475-B: a location message is ready without any media key', () => {
	const result = inspectMediaDownload({ locationMessage: { degreesLatitude: -6.2, degreesLongitude: 106.8 } })
	assert.equal(result.status, 'ready')
	assert.equal(result.location?.degreesLatitude, -6.2)
})

test('D-1475-B: wrapper cycles and excessive nesting are unavailable, never a hang', () => {
	const cyclic = {}
	cyclic.viewOnceMessage = { message: cyclic }
	const cycleResult = inspectMediaDownload(cyclic)
	assert.equal(cycleResult.status, 'unavailable')
	assert.equal(cycleResult.reason, 'wrapper-cycle')

	let deep = { imageMessage: readyImage }
	for (let i = 0; i < 20; i++) {
		deep = { ephemeralMessage: { message: deep } }
	}

	const deepResult = inspectMediaDownload(deep)
	assert.equal(deepResult.status, 'unavailable')
	assert.equal(deepResult.reason, 'wrapper-too-deep')
})

test('D-1475-B: the internal parsed-message shape is classified too, junk input never throws', () => {
	const parsed = inspectMediaDownload({ content: { image: { mediaKey: KEY, directPath: '/mms/image/abc', fileSha256: SHA } } })
	assert.equal(parsed.status, 'ready')
	assert.equal(parsed.mediaType, 'image')

	const textOnly = inspectMediaDownload({ content: { text: 'hello' } })
	assert.equal(textOnly.status, 'unavailable')

	assert.equal(inspectMediaDownload(null).status, 'unavailable')
	assert.equal(inspectMediaDownload(undefined).reason, 'message-absent')
	assert.equal(inspectMediaDownload('junk').status, 'unavailable')
	assert.equal(inspectMediaDownload({ conversation: 'hi' }).status, 'unavailable')
})
