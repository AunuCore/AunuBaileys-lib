// Fix 3.0.5 regression tests for the media cluster:
// HB-633 add. 3 (inspect hash length), HB-747 (maxDownloadBytes
// validation), HB-757 (directPath type guard), HB-769 (constructor
// options guard), HB-777 (constructor port guard), HB-764
// (streaming-body chunk amplification), D-1698-A (placeholder media
// host fallback). Fully offline: fake SessionPort + fake fetches.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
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

const mediaConnResult = (hosts, ttl = '3600') =>
	iqResult([
		node(
			'media_conn',
			{ auth: 'auth-token', ttl },
			hosts.map((hostname) => node('host', { hostname }))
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

const validPort = () => new FakePort(() => mediaConnResult(['h1.example.test']))

// ---- helpers ----------------------------------------------------------------

const sha256 = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())

const bufferedResponse = (bytes) => ({
	ok: true,
	status: 200,
	json: async () => {
		throw new Error('not json')
	},
	arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
})

/** A plaintext (HB-724) download request for `bytes` against `extra` locators. */
const plaintextRequest = (bytes, extra = {}) => {
	const digest = sha256(bytes)
	return { mediaType: 'image', fileSha256: digest, fileEncSha256: digest, ...extra }
}

const isInvalidRequest = (error) => error instanceof KernelError && error.code === 'service/invalid-request'

// ---- HB-633 addendum 3: inspect only returns exactly-32-byte hashes ----------

const inspectImage = (extra = {}) =>
	inspectMediaDownload({
		imageMessage: {
			mediaKey: new Uint8Array(32).fill(7),
			directPath: '/mms/image/xyz',
			mimetype: 'image/jpeg',
			...extra
		}
	})

// HB-982 add. 107 supersedes the ready half of these verdicts:
// a wrong-length plaintext digest now surfaces incomplete
// (missing-media-hash) instead of earning a plain ready with
// the hash silently dropped — it still must not be handed
// back as usable. A wrong-length encrypted digest still just
// reads as absent beside a valid plaintext digest.
test('HB-633 add.3: a 16-byte fileSha256 is not returned by inspectMediaDownload', () => {
	const result = inspectImage({ fileSha256: new Uint8Array(16).fill(1) })
	assert.equal(result.status, 'unavailable')
	assert.equal(result.reason, 'missing-media-hash')
	assert.equal(result.media, undefined, 'a non-32-byte hash must not be handed back as usable')
})

test('HB-633 add.3: a 16-byte fileEncSha256 is not returned by inspectMediaDownload', () => {
	const result = inspectImage({ fileSha256: new Uint8Array(32).fill(5), fileEncSha256: new Uint8Array(16).fill(1) })
	assert.equal(result.status, 'ready')
	assert.equal(result.media.fileEncSha256, undefined)
})

test('HB-633 add.3: a 33-byte fileSha256 is not returned by inspectMediaDownload', () => {
	const result = inspectImage({ fileSha256: new Uint8Array(33).fill(1) })
	assert.equal(result.status, 'unavailable')
	assert.equal(result.reason, 'missing-media-hash')
	assert.equal(result.media, undefined)
})

test('HB-633 add.3: 32-byte hashes are still returned verbatim (control)', () => {
	const plain = new Uint8Array(32).fill(1)
	const enc = new Uint8Array(32).fill(2)
	const result = inspectImage({ fileSha256: plain, fileEncSha256: enc })
	assert.equal(result.status, 'ready')
	assert.deepEqual(result.media.fileSha256, plain)
	assert.deepEqual(result.media.fileEncSha256, enc)
})

// ---- HB-747: invalid maxDownloadBytes throws instead of defaulting -----------

test('HB-747: invalid maxDownloadBytes values throw service/invalid-request from the constructor', () => {
	for (const bad of [0, -1024, Number.NaN, 1.5, Number.POSITIVE_INFINITY]) {
		assert.throws(
			() => new MediaService(validPort(), undefined, { maxDownloadBytes: bad }),
			isInvalidRequest,
			`maxDownloadBytes ${String(bad)} must be rejected, not silently replaced by the 256 MiB default`
		)
	}
})

test('HB-747: a valid maxDownloadBytes is still enforced as the download cap (control)', async () => {
	const bytes = new TextEncoder().encode('x'.repeat(100))
	const media = new MediaService(validPort(), undefined, { maxDownloadBytes: 10, fetch: async () => bufferedResponse(bytes) })
	await assert.rejects(
		media.downloadMedia(plaintextRequest(bytes, { url: 'https://mmg.whatsapp.net/mms/image/xyz' })),
		(error) => error instanceof KernelError && error.code === 'service/media-too-large'
	)

	const roomy = new MediaService(validPort(), undefined, { maxDownloadBytes: 1000, fetch: async () => bufferedResponse(bytes) })
	const out = await roomy.downloadMedia(plaintextRequest(bytes, { url: 'https://mmg.whatsapp.net/mms/image/xyz' }))
	assert.deepEqual(out, bytes)
})

// ---- HB-757: non-string directPath is a structured error ---------------------

test('HB-757: a non-string directPath rejects with service/invalid-request, never a raw TypeError', async () => {
	const media = new MediaService(validPort(), undefined, { fetch: async () => bufferedResponse(new Uint8Array(0)) })
	for (const bad of [123, {}, true]) {
		await assert.rejects(
			media.downloadMedia({ directPath: bad, mediaKey: new Uint8Array(32).fill(3), mediaType: 'image' }),
			(error) => isInvalidRequest(error) && !(error instanceof TypeError),
			`directPath ${JSON.stringify(bad)} must be rejected with a structured error`
		)
	}
})

test('HB-757: a string directPath with an explicit mediaHost still downloads (control)', async () => {
	const bytes = new TextEncoder().encode('direct path payload, long enough to matter')
	const fetched = []
	const media = new MediaService(validPort(), undefined, {
		fetch: async (url) => {
			fetched.push(url)
			return bufferedResponse(bytes)
		}
	})
	const out = await media.downloadMedia(
		plaintextRequest(bytes, { directPath: '/mms/image/xyz', mediaHost: 'mmg.whatsapp.net' })
	)
	assert.deepEqual(out, bytes)
	assert.deepEqual(fetched, ['https://mmg.whatsapp.net/mms/image/xyz'])
})

// ---- HB-769: constructor guards a null / non-object options ------------------

test('HB-769: options null throws service/invalid-request from the constructor, not a raw TypeError', () => {
	assert.throws(() => new MediaService(validPort(), undefined, null), (error) => isInvalidRequest(error) && !(error instanceof TypeError))
})

test('HB-769: a non-object options value throws service/invalid-request from the constructor', () => {
	assert.throws(() => new MediaService(validPort(), undefined, 'nope'), isInvalidRequest)
})

test('HB-769: options undefined still constructs with defaults (control)', () => {
	const media = new MediaService(validPort(), undefined, undefined)
	assert.ok(media instanceof MediaService)
})

// ---- HB-777: constructor guards a null / malformed port ----------------------

test('HB-777: a null, undefined or query-less port throws service/invalid-request from the constructor', () => {
	for (const bad of [null, undefined, {}]) {
		assert.throws(
			() => new MediaService(bad),
			(error) => isInvalidRequest(error) && !(error instanceof TypeError),
			`port ${JSON.stringify(bad)} must be rejected at construction, not on first method call`
		)
	}
})

test('HB-777: a valid port still constructs and refreshes the media connection (control)', async () => {
	const media = new MediaService(validPort(), undefined, { fetch: async () => bufferedResponse(new Uint8Array(0)) })
	const conn = await media.refreshMediaConn(false)
	assert.equal(conn.hosts[0].hostname, 'h1.example.test')
})

// ---- HB-764: the streaming body reader must not amplify heap per chunk -------

const chunkedStream = (bytes, chunkSize, batch = 128) => {
	let offset = 0
	return new ReadableStream({
		pull(controller) {
			if (offset >= bytes.length) {
				controller.close()
				return
			}

			for (let n = 0; n < batch && offset < bytes.length; n++) {
				const end = Math.min(offset + chunkSize, bytes.length)
				controller.enqueue(bytes.subarray(offset, end))
				offset = end
			}
		}
	})
}

const streamingResponse = (bytes, chunkSize) => ({
	ok: true,
	status: 200,
	json: async () => {
		throw new Error('not json')
	},
	arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
	body: chunkedStream(bytes, chunkSize)
})

test('HB-764: a 128 KiB body delivered as 1-byte chunks stays within a small heap multiple of its byte total', async () => {
	const bytes = new Uint8Array(128 * 1024)
	for (let i = 0; i < bytes.length; i++) {
		bytes[i] = i % 251
	}

	const media = new MediaService(validPort(), undefined, { fetch: async () => streamingResponse(bytes, 1) })
	const base = process.memoryUsage().heapUsed
	let peak = base
	let settled = false
	const pending = media
		.downloadMedia(plaintextRequest(bytes, { url: 'https://mmg.whatsapp.net/mms/image/drip' }))
		.then((out) => {
			settled = true
			return out
		})
	while (!settled) {
		peak = Math.max(peak, process.memoryUsage().heapUsed)
		await new Promise((resolve) => setImmediate(resolve))
	}

	const out = await pending
	assert.deepEqual(out, bytes, 'the drip-fed body must still reassemble byte-exactly')
	assert.ok(
		peak - base < 16 * 1024 * 1024,
		`peak heap grew by ${((peak - base) / 1024 / 1024).toFixed(1)} MiB for a 128 KiB body — per-chunk retention is back`
	)
})

test('HB-764: a body delivered as a few large chunks still reassembles byte-exactly (control)', async () => {
	const bytes = new Uint8Array(256 * 1024)
	for (let i = 0; i < bytes.length; i++) {
		bytes[i] = (i * 7) % 253
	}

	const media = new MediaService(validPort(), undefined, { fetch: async () => streamingResponse(bytes, 64 * 1024) })
	const out = await media.downloadMedia(plaintextRequest(bytes, { url: 'https://mmg.whatsapp.net/mms/image/chunks' }))
	assert.deepEqual(out, bytes)
})

// ---- D-1698-A: placeholder-host urls fall back to the default media host -----

test('D-1698-A: a url-only download on the placeholder host a.whatsapp.net is fetched from the default host instead', async () => {
	const bytes = new TextEncoder().encode('placeholder host payload, long enough to matter')
	const fetched = []
	const media = new MediaService(validPort(), undefined, {
		fetch: async (url) => {
			fetched.push(url)
			return bufferedResponse(bytes)
		}
	})
	const out = await media.downloadMedia(
		plaintextRequest(bytes, { url: 'https://a.whatsapp.net/mms/image/xyz?token=abc' })
	)
	assert.deepEqual(out, bytes)
	assert.equal(fetched.length, 1)
	assert.ok(
		fetched[0].startsWith('https://mmg.whatsapp.net/mms/image/xyz'),
		`the placeholder host must be re-pointed at the default host, got ${fetched[0]}`
	)
})

test('D-1698-A: an ordinary allowlisted url is fetched verbatim (control)', async () => {
	const bytes = new TextEncoder().encode('ordinary host payload, long enough to matter')
	const fetched = []
	const media = new MediaService(validPort(), undefined, {
		fetch: async (url) => {
			fetched.push(url)
			return bufferedResponse(bytes)
		}
	})
	const out = await media.downloadMedia(plaintextRequest(bytes, { url: 'https://mmg.whatsapp.net/mms/image/xyz' }))
	assert.deepEqual(out, bytes)
	assert.deepEqual(fetched, ['https://mmg.whatsapp.net/mms/image/xyz'])
})
