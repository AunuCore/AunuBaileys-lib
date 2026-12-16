// Fix 3.0.3 regression tests for the media cluster:
// HB-662 (+ add. 1) ttl sanitisation, HB-683 skip budget,
// HB-687 viewOnce falsy markers, HB-709 initial-refresh fallback,
// HB-710 single-attempt fetch wrapping, HB-714 invalid-response
// propagation, HB-633 add. 2 exact 32-byte inspect key,
// HB-632 add. 1 marked-but-malformed view-once media verdict.
// Fully offline: fake SessionPort + fake fetches only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { MediaService } from '../dist/esm/services/media.js'
import { inspectMediaDownload } from '../dist/esm/services/media-inspect.js'
import { ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'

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

const jsonResponse = (payload) => {
	const body = new TextEncoder().encode(JSON.stringify(payload))
	return {
		ok: true,
		status: 200,
		json: async () => JSON.parse(new TextDecoder().decode(body)),
		arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)
	}
}

const okUploadResponse = (host) => jsonResponse({ direct_path: '/mms/image/abc', url: `https://${host}/mms/image/abc` })

const plaintext = new TextEncoder().encode('hello media world, this payload is well over ten bytes')

// ---- HB-662 + addendum 1: ttl is clamped into a sane range -------------------

test('HB-662: a giant finite ttl is clamped so the cache still expires', async () => {
	let now = 1_000_000
	const port = new FakePort(() => mediaConnResult(['h1.example.test'], '1e308'))
	const media = new MediaService(port, undefined, { now: () => now, fetch: async () => okUploadResponse('h1.example.test') })

	const conn = await media.refreshMediaConn(false)
	assert.ok(conn.ttlSeconds <= 86_400, `ttlSeconds ${conn.ttlSeconds} must be clamped`)
	assert.ok(Number.isFinite(conn.ttlSeconds * 1000))

	now += conn.ttlSeconds * 1000 + 1
	await media.refreshMediaConn(false)
	assert.equal(port.queries.length, 2, 'cache must be re-fetched once the clamped ttl lapses')
})

test('HB-662 add.1: a fractional ttl below 1s is raised to the floor, not truncated to 0', async () => {
	let now = 1_000_000
	const port = new FakePort(() => mediaConnResult(['h1.example.test'], '0.5'))
	const media = new MediaService(port, undefined, { now: () => now, fetch: async () => okUploadResponse('h1.example.test') })

	const conn = await media.refreshMediaConn(false)
	assert.ok(conn.ttlSeconds >= 60, `ttlSeconds ${conn.ttlSeconds} must be at least the 60s floor`)

	now += 30_000
	await media.refreshMediaConn(false)
	assert.equal(port.queries.length, 1, 'cache must still be fresh inside the floored ttl')
})

// ---- HB-683: size skips do not consume the attempt budget --------------------

test('HB-683: a capable host behind eight too-small hosts is still attempted', async () => {
	const smallHosts = Array.from({ length: 8 }, (_, i) => ({ hostname: `small${i}.example.test`, maxContentLengthBytes: 10 }))
	const port = new FakePort(() => mediaConnResult([...smallHosts, 'big.example.test']))
	const fetched = []
	const fetch = async (url) => {
		fetched.push(url)
		return okUploadResponse('big.example.test')
	}
	const media = new MediaService(port, undefined, { fetch })

	const result = await media.uploadMedia(plaintext, { mediaType: 'image' })
	assert.equal(result.directPath, '/mms/image/abc')
	assert.equal(fetched.length, 1, 'only the capable host is fetched')
	assert.ok(fetched[0].startsWith('https://big.example.test/'), `expected the big host, got ${fetched[0]}`)
})

// ---- HB-687: falsy viewOnce markers do not mark a message view-once ----------

const validImage = (extra = {}) => ({
	imageMessage: {
		mediaKey: new Uint8Array(32).fill(7),
		directPath: '/mms/image/xyz',
		mimetype: 'image/jpeg',
		// HB-982 add. 107: a complete record carries its
		// 32-byte plaintext digest — without it the verdict
		// is missing-media-hash, not ready.
		fileSha256: new Uint8Array(32).fill(5),
		...extra
	}
})

for (const falsy of [0, null, '']) {
	test(`HB-687: envelope viewOnce ${JSON.stringify(falsy)} does not mark the message view-once`, () => {
		const result = inspectMediaDownload({ viewOnce: falsy, ...validImage() })
		assert.equal(result.status, 'ready')
		assert.equal(result.viewOnce, false)
	})
}

test('HB-687: envelope viewOnce 1 still marks the message view-once (control)', () => {
	const result = inspectMediaDownload({ viewOnce: 1, ...validImage() })
	assert.equal(result.status, 'ready')
	assert.equal(result.viewOnce, true)
})

test('HB-687: media-node viewOnce 0 does not mark the message view-once', () => {
	const result = inspectMediaDownload(validImage({ viewOnce: 0 }))
	assert.equal(result.status, 'ready')
	assert.equal(result.viewOnce, false)
})

// ---- HB-633 addendum 2: inspect requires an exactly 32-byte key --------------

test('HB-633 add.2: a 16-byte mediaKey verdicts missing-media-key, not ready', () => {
	const result = inspectMediaDownload({
		imageMessage: { mediaKey: new Uint8Array(16).fill(7), directPath: '/mms/image/xyz', mimetype: 'image/jpeg' }
	})
	assert.equal(result.status, 'unavailable')
	assert.equal(result.reason, 'missing-media-key')
})

test('HB-633 add.2: a 33-byte mediaKey verdicts missing-media-key, not ready', () => {
	const result = inspectMediaDownload({
		imageMessage: { mediaKey: new Uint8Array(33).fill(7), directPath: '/mms/image/xyz', mimetype: 'image/jpeg' }
	})
	assert.equal(result.status, 'unavailable')
	assert.equal(result.reason, 'missing-media-key')
})

// ---- HB-709: initial refresh failure falls back to the cached connection -----

test('HB-709: uploadMedia uses the cached connection when the initial refresh fails', async () => {
	let now = 1_000_000
	let failing = false
	const port = new FakePort(() => {
		if (failing) {
			throw new Error('iq transport down')
		}

		return mediaConnResult(['cached.example.test'], '3600')
	})
	const media = new MediaService(port, undefined, { now: () => now, fetch: async () => okUploadResponse('cached.example.test') })

	await media.refreshMediaConn(false)
	now += 3_601_000
	failing = true

	const result = await media.uploadMedia(plaintext, { mediaType: 'image' })
	assert.equal(result.directPath, '/mms/image/abc')
})

test('HB-709: uploadMedia still fails when the initial refresh fails and no cache exists', async () => {
	const port = new FakePort(() => {
		throw new Error('iq transport down')
	})
	const media = new MediaService(port, undefined, { fetch: async () => okUploadResponse('x.example.test') })

	await assert.rejects(media.uploadMedia(plaintext, { mediaType: 'image' }), /iq transport down/)
})

// ---- HB-710: single-attempt downloads wrap raw fetch rejections --------------

test('HB-710: a raw fetch rejection on the url path surfaces as service/download-failed', async () => {
	const port = new FakePort(() => mediaConnResult(['h1.example.test']))
	const fetch = async () => {
		throw new Error('socket exploded')
	}
	const media = new MediaService(port, undefined, { fetch })

	await assert.rejects(
		media.downloadMedia({ url: 'https://mmg.whatsapp.net/mms/image/xyz', mediaKey: new Uint8Array(32).fill(3), mediaType: 'image' }),
		(error) => error instanceof KernelError && error.code === 'service/download-failed'
	)
})

test('HB-710: a raw fetch rejection on the mediaHost path surfaces as service/download-failed', async () => {
	const port = new FakePort(() => mediaConnResult(['h1.example.test']))
	const fetch = async () => {
		throw new TypeError('fetch failed')
	}
	const media = new MediaService(port, undefined, { fetch })

	await assert.rejects(
		media.downloadMedia({
			directPath: '/mms/image/xyz',
			mediaHost: 'mmg.whatsapp.net',
			mediaKey: new Uint8Array(32).fill(3),
			mediaType: 'image'
		}),
		(error) => error instanceof KernelError && error.code === 'service/download-failed'
	)
})

// ---- HB-714: invalid upload responses propagate without retry ----------------

test('HB-714: a non-JSON upload response propagates service/invalid-response with no retry', async () => {
	const port = new FakePort(() => mediaConnResult(['a.example.test', 'b.example.test']))
	const body = new TextEncoder().encode('<html>not json</html>')
	let fetches = 0
	const fetch = async () => {
		fetches += 1
		return {
			ok: true,
			status: 200,
			json: async () => {
				throw new Error('not json')
			},
			arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)
		}
	}
	const media = new MediaService(port, undefined, { fetch })

	await assert.rejects(
		media.uploadMedia(plaintext, { mediaType: 'image' }),
		(error) => error instanceof KernelError && error.code === 'service/invalid-response'
	)
	assert.equal(fetches, 1, 'an invalid response must not be retried on the next host')
})

test('HB-714: a JSON upload response without direct_path/url propagates service/invalid-response with no retry', async () => {
	const port = new FakePort(() => mediaConnResult(['a.example.test', 'b.example.test']))
	let fetches = 0
	const fetch = async () => {
		fetches += 1
		return jsonResponse({ unexpected: true })
	}
	const media = new MediaService(port, undefined, { fetch })

	await assert.rejects(
		media.uploadMedia(plaintext, { mediaType: 'image' }),
		(error) => error instanceof KernelError && error.code === 'service/invalid-response'
	)
	assert.equal(fetches, 1)
})

// ---- HB-632 addendum 1 ------------------------------------------------------

const voMessage = (content, viewOnce) => ({
	chatId: '6281212@s.whatsapp.net',
	id: 'm1',
	content,
	...(viewOnce !== undefined ? { viewOnce } : {})
})

test('HB-632 add.1: envelope-marked view-once with a malformed media slot fails view-once-no-media, not not-view-once', async () => {
	let calls = 0
	const downloader = new ViewOnceDownloader(async () => {
		calls += 1
		return new Uint8Array([1, 2, 3])
	})
	// Pre-fix this was runtime/not-view-once: hasMediaSlot saw the
	// 'image' key and the verdict branch never asked whether the
	// message was marked. The message IS view-once (v2); it is the
	// media that is unusable.
	await assert.rejects(
		() => downloader.downloadViewOnce(voMessage({ image: 'junk-string-not-a-record' }, 'v2')),
		(error) => error instanceof KernelError && error.code === 'runtime/view-once-no-media'
	)
	assert.equal(calls, 0, 'the download port must not be called for malformed media')
})

test('HB-632 add.1: envelope-marked view-once with no media at all still fails view-once-no-media (control)', async () => {
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([1, 2, 3]))
	await assert.rejects(
		() => downloader.downloadViewOnce(voMessage({ text: 'hello' }, 'v2')),
		(error) => error instanceof KernelError && error.code === 'runtime/view-once-no-media'
	)
})

test('HB-632 add.1: unmarked message with a malformed media slot still fails not-view-once (control)', async () => {
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([1, 2, 3]))
	await assert.rejects(
		() => downloader.downloadViewOnce(voMessage({ image: 'junk-string-not-a-record' })),
		(error) => error instanceof KernelError && error.code === 'runtime/not-view-once'
	)
})

test('HB-632 add.1: valid envelope-marked view-once media still downloads (control)', async () => {
	let calls = 0
	const downloader = new ViewOnceDownloader(async () => {
		calls += 1
		return new Uint8Array([1, 2, 3])
	})
	const key32 = new Uint8Array(32).fill(7)
	const result = await downloader.downloadViewOnce(
		voMessage({ image: { mediaKey: key32, url: 'https://mmg.whatsapp.net/x' } }, 'v2')
	)
	assert.equal(result.type, 'image')
	assert.deepEqual([...result.data], [1, 2, 3])
	assert.equal(calls, 1)
})
