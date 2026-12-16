// fix314-f1-media.test.mjs — Batch F1 (3.0.14) regression tests for
// the media upload/download batch:
// - HB-974 add. 1: PhotoReactions.prepare() guard was looser than
//   the encoder (hash/key lengths, mimetype, negative timestamp),
//   so a descriptor no send could encode still poisoned the
//   6-hour cache. The guard now matches the encoder.
// - HB-877 add. 9: a stream error after the final byte resumed
//   with Range: bytes=<total>- and failed on the correct 416,
//   discarding a complete blob. It now returns the held bytes.
// - HB-853 add. 4: a wrong-length view-once hash (and an
//   off-allowlist locator) counted as usable credentials. The
//   predicate now demands 32-byte hashes and a locator the
//   downloader accepts, and wrong-length hashes are not forwarded.
// - HB-878 add. 6: an upload response with one empty-string
//   locator and one valid locator was refused terminally. Empty
//   locators now normalise to absent at extraction.
// - HB-633 add. 5: inspectMediaDownload reported 'ready' for
//   locators the downloader refuses. Invalid locators are dropped
//   from the returned media, like wrong-length hashes before.
// - HB-957 add. 1: a supplied fileEncSha256 was never verified
//   against the encrypted blob. It is checked before decryption.
// - HB-998: concurrent PhotoReactions prepares of one sticker
//   uploaded twice. Prepares now share one in-flight upload.
// - HB-984 add. 1: the classifier was blind to the nested
//   product.image slot. A complete product image is 'ready' as
//   media type 'product'.
// - HB-878 add. 7: the music host allowlist gate was port-blind.
//   parseMusicUrlHost now refuses a non-default port.
// - HB-1010: discarded media response bodies were never
//   cancelled (redirect hop, HTTP error, refused redirect, fetch
//   that lost the timeout race). They are cancelled best-effort.
// - HB-676 add. 20: buildSoundSticker's second upload throwing
//   synchronously orphaned the first upload's promise. Upload
//   starts are wrapped so a sync throw becomes a rejection.
// - HB-987: HistorySyncService.dispose() mid-download still
//   emitted the chunk and re-armed the pause timer. Disposal is
//   re-checked after the download await.
// - HB-990: history-sync inflate had no output cap. It is capped
//   at MAX_HISTORY_SYNC_INFLATED_BYTES.
//
// Fully offline: fake ports + fake fetches only.

import assert from 'node:assert/strict'
import { createCipheriv, createHash, createHmac, hkdfSync } from 'node:crypto'
import test from 'node:test'
import { deflateSync } from 'node:zlib'

import { TypedBus } from '../dist/esm/bus/bus.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { HistorySyncService } from '../dist/esm/services/history-pipeline.js'
import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { MediaService } from '../dist/esm/services/media.js'
import { getMediaType, inspectMediaDownload } from '../dist/esm/services/media-inspect.js'
import { PhotoReactions } from '../dist/esm/services/photo-reactions.js'
import { buildSoundSticker } from '../dist/esm/services/sound-sticker.js'
import { isMusicHostAllowed, parseMusicUrlHost } from '../dist/esm/services/status-stickers.js'
import { ViewOnceDownloader, hasUsableMediaCredentials, isSufficientStoredMessage } from '../dist/esm/services/view-once-download.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const sha256 = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
const KEY = new Uint8Array(32).fill(9)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ---- fake media SessionPort + fetch -------------------------------------------

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const mediaConnResult = (hosts) =>
	node('iq', { type: 'result' }, [
		node(
			'media_conn',
			{ auth: 'auth-token', ttl: '3600' },
			hosts.map((hostname) => node('host', { hostname }))
		)
	])

class MediaFakePort {
	constructor(hosts = ['mmg.whatsapp.net']) {
		this.hosts = hosts
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
	}

	sendNode() {}

	async query() {
		return mediaConnResult(this.hosts)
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
}

const headersOf = (map) => ({
	get: (name) => (Object.prototype.hasOwnProperty.call(map, name.toLowerCase()) ? map[name.toLowerCase()] : null)
})

/** A response whose body counts cancels; `chunks` are read in order, then `readError` (when set) fails the read. */
const streamResponse = (status, headers, chunks, extra = {}) => {
	const cancels = { count: 0 }
	let index = 0
	const reader = {
		read: async () => {
			if (index < chunks.length) {
				const value = chunks[index]
				index += 1
				return { done: false, value }
			}

			if (extra.readError !== undefined) {
				throw extra.readError
			}

			return { done: true, value: undefined }
		},
		cancel: async () => {
			cancels.count += 1
		}
	}
	const response = {
		ok: status >= 200 && status < 300,
		status,
		json: async () => ({}),
		arrayBuffer: async () => {
			throw new Error('streaming fake has no buffered body')
		},
		body: {
			getReader: () => reader,
			cancel: async () => {
				cancels.count += 1
			}
		},
		headers: headersOf(headers),
		...(extra.url !== undefined ? { url: extra.url } : {})
	}
	return { response, cancels }
}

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

const scriptedFetch = (handlers) => {
	let fetches = 0
	const urls = []
	const fetch = async (url, init) => {
		fetches += 1
		urls.push(url)
		const handler = handlers[Math.min(fetches - 1, handlers.length - 1)]
		return handler(url, init)
	}

	return { fetch, fetches: () => fetches, urls }
}

const mediaWithFetch = (fetch, options = {}) => new MediaService(new MediaFakePort(), undefined, { fetch, ...options })

const PLAIN = new Uint8Array(34).map((_, i) => (i * 3) % 251)
const plainRequest = (plain) => {
	const hash = sha256(plain)
	return { url: 'https://mmg.whatsapp.net/x', mediaType: 'image', fileSha256: hash, fileEncSha256: hash }
}

// ---- HB-877 add. 9: stream error after the final byte ---------------------------

test('HB-877 add. 9: a stream that fails after delivering every byte returns the complete blob in one fetch', async () => {
	const { response } = streamResponse(200, { 'content-length': String(PLAIN.length) }, [PLAIN], {
		readError: new Error('connection reset after the final byte')
	})
	const { fetch, fetches } = scriptedFetch([
		() => response,
		() => streamResponse(416, {}, []).response
	])
	const media = mediaWithFetch(fetch)
	const out = await media.downloadMedia(plainRequest(PLAIN))
	assert.deepEqual(out, PLAIN)
	assert.equal(fetches(), 1, 'no Range: bytes=<total>- resume is attempted')
})

test('HB-877 add. 9 control: a stream that fails short of the total still resumes', async () => {
	const head = PLAIN.subarray(0, 10)
	const tail = PLAIN.subarray(10)
	const first = streamResponse(200, { 'content-length': String(PLAIN.length) }, [head], {
		readError: new Error('connection reset mid-body')
	})
	const second = streamResponse(
		206,
		{ 'content-range': `bytes 10-${PLAIN.length - 1}/${PLAIN.length}`, 'content-length': String(tail.length) },
		[tail]
	)
	const { fetch, fetches } = scriptedFetch([() => first.response, () => second.response])
	const media = mediaWithFetch(fetch)
	const out = await media.downloadMedia(plainRequest(PLAIN))
	assert.deepEqual(out, PLAIN)
	assert.equal(fetches(), 2)
})

// ---- HB-1010: discarded bodies are cancelled -------------------------------------

test('HB-1010: a redirect hop body is cancelled before the next hop is fetched', async () => {
	const hop = streamResponse(302, { location: 'https://mmg.whatsapp.net/y' }, [new Uint8Array([1])])
	const final = streamResponse(200, { 'content-length': String(PLAIN.length) }, [PLAIN])
	const { fetch, fetches } = scriptedFetch([() => hop.response, () => final.response])
	const media = mediaWithFetch(fetch)
	const out = await media.downloadMedia(plainRequest(PLAIN))
	assert.deepEqual(out, PLAIN)
	assert.equal(fetches(), 2)
	assert.equal(hop.cancels.count, 1, 'the discarded hop body was cancelled')
})

test('HB-1010: a refused redirect body is cancelled', async () => {
	const hop = streamResponse(302, { location: 'https://evil.example.test/y' }, [new Uint8Array([1])])
	const { fetch, fetches } = scriptedFetch([() => hop.response])
	const media = mediaWithFetch(fetch)
	await assert.rejects(() => media.downloadMedia(plainRequest(PLAIN)), hasCode('service/download-failed'))
	assert.equal(fetches(), 1)
	assert.equal(hop.cancels.count, 1)
})

test('HB-1010: a download HTTP error body is cancelled', async () => {
	const error = streamResponse(500, {}, [new Uint8Array([1])])
	const { fetch } = scriptedFetch([() => error.response])
	const media = mediaWithFetch(fetch)
	await assert.rejects(() => media.downloadMedia(plainRequest(PLAIN)), hasCode('service/download-failed'))
	assert.equal(error.cancels.count, 1)
})

test('HB-1010: an upload HTTP error body is cancelled', async () => {
	const error = streamResponse(503, {}, [new Uint8Array([1])])
	const { fetch } = scriptedFetch([() => error.response])
	const media = mediaWithFetch(fetch)
	await assert.rejects(
		() => media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image', mediaKey: KEY }),
		hasCode('service/upload-failed')
	)
	assert.equal(error.cancels.count, 1)
})

test('HB-1010: a fetch that resolves after losing the timeout race has its body cancelled', async () => {
	const late = streamResponse(200, { 'content-length': String(PLAIN.length) }, [PLAIN])
	const fetch = async () => {
		await sleep(60)
		return late.response
	}

	const media = mediaWithFetch(fetch, { timeoutMs: 20 })
	await assert.rejects(() => media.downloadMedia(plainRequest(PLAIN)), hasCode('service/media-timeout'))
	await sleep(90)
	assert.equal(late.cancels.count, 1, 'the late body was cancelled once it arrived')
})

// ---- HB-878 add. 6: empty-string upload locators ----------------------------------

const uploadWithPayload = (payload) => {
	let fetches = 0
	const fetch = async () => {
		fetches += 1
		return jsonUploadResponse(payload)
	}

	return { media: new MediaService(new MediaFakePort(['up.example.test']), undefined, { fetch }), fetches: () => fetches }
}

test('HB-878 add. 6: an empty direct_path beside a valid url is accepted', async () => {
	const { media, fetches } = uploadWithPayload({ direct_path: '', url: 'https://mmg.whatsapp.net/dl/ok' })
	const out = await media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image', mediaKey: KEY })
	assert.equal(out.url, 'https://mmg.whatsapp.net/dl/ok')
	assert.equal(fetches(), 1)
})

test('HB-878 add. 6: an empty url beside a valid direct_path is accepted', async () => {
	const { media } = uploadWithPayload({ direct_path: '/dl/ok', url: '' })
	const out = await media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image', mediaKey: KEY })
	assert.equal(out.directPath, '/dl/ok')
	assert.equal(out.url, 'https://up.example.test/dl/ok')
})

test('HB-878 add. 6 control: both locators empty is still invalid-response', async () => {
	const { media } = uploadWithPayload({ direct_path: '', url: '' })
	await assert.rejects(
		() => media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image', mediaKey: KEY }),
		hasCode('service/invalid-response')
	)
})

// ---- HB-957 add. 1: fileEncSha256 verified against the blob ------------------------

const encryptWithInfo = (plaintext, mediaKey, info) => {
	const expanded = new Uint8Array(hkdfSync('sha256', mediaKey, new Uint8Array(0), new TextEncoder().encode(info), 112))
	const cipher = createCipheriv('aes-256-cbc', expanded.subarray(16, 48), expanded.subarray(0, 16))
	const ciphertext = new Uint8Array(Buffer.concat([cipher.update(plaintext), cipher.final()]))
	const mac = new Uint8Array(
		createHmac('sha256', expanded.subarray(48, 80)).update(expanded.subarray(0, 16)).update(ciphertext).digest()
	).subarray(0, 10)
	return new Uint8Array(Buffer.concat([ciphertext, mac]))
}

const encDownload = (blob, request) => {
	const { fetch } = scriptedFetch([() => streamResponse(200, { 'content-length': String(blob.length) }, [blob]).response])
	return mediaWithFetch(fetch).downloadMedia({ url: 'https://mmg.whatsapp.net/mms/image/enc', mediaType: 'image', ...request })
}

test('HB-957 add. 1: a wrong fileEncSha256 alone (no plaintext hash) is refused', async () => {
	const mediaKey = new Uint8Array(32).fill(7)
	const blob = encryptWithInfo(new TextEncoder().encode('plaintext-B2-payload'), mediaKey, 'WhatsApp Image Keys')
	await assert.rejects(
		() => encDownload(blob, { mediaKey, fileEncSha256: sha256(new TextEncoder().encode('some other blob')) }),
		hasCode('service/media-hash-mismatch')
	)
})

test('HB-957 add. 1: a substituted blob under a reused key is refused by the enc hash of the original', async () => {
	const mediaKey = new Uint8Array(32).fill(7)
	const blob1 = encryptWithInfo(new TextEncoder().encode('plaintext-B1-payload'), mediaKey, 'WhatsApp Image Keys')
	const blob2 = encryptWithInfo(new TextEncoder().encode('plaintext-B2-payload'), mediaKey, 'WhatsApp Image Keys')
	await assert.rejects(
		() => encDownload(blob2, { mediaKey, fileEncSha256: sha256(blob1) }),
		hasCode('service/media-hash-mismatch')
	)
})

test('HB-957 add. 1: a correct plaintext hash does not excuse a wrong enc hash', async () => {
	const mediaKey = new Uint8Array(32).fill(7)
	const plaintext = new TextEncoder().encode('plaintext-B2-payload')
	const blob = encryptWithInfo(plaintext, mediaKey, 'WhatsApp Image Keys')
	await assert.rejects(
		() => encDownload(blob, { mediaKey, fileSha256: sha256(plaintext), fileEncSha256: sha256(new TextEncoder().encode('nope')) }),
		hasCode('service/media-hash-mismatch')
	)
})

test('HB-957 add. 1 control: matching enc and plaintext hashes download', async () => {
	const mediaKey = new Uint8Array(32).fill(7)
	const plaintext = new TextEncoder().encode('plaintext-B2-payload')
	const blob = encryptWithInfo(plaintext, mediaKey, 'WhatsApp Image Keys')
	const out = await encDownload(blob, { mediaKey, fileSha256: sha256(plaintext), fileEncSha256: sha256(blob) })
	assert.deepEqual(out, plaintext)
})

// ---- HB-633 add. 5: inspector locator validity --------------------------------------

const keyedMedia = (extra) => ({
	mediaKey: KEY,
	mimetype: 'image/jpeg',
	fileSha256: new Uint8Array(32).fill(5),
	fileEncSha256: new Uint8Array(32).fill(6),
	...extra
})

test('HB-633 add. 5: locators the downloader refuses do not earn a ready verdict', () => {
	for (const extra of [
		{ directPath: 'relative/path' },
		{ url: 'https://evil.example.test/x' },
		{ url: 'http://mmg.whatsapp.net/x' },
		{ directPath: '/../etc' }
	]) {
		const result = inspectMediaDownload({ imageMessage: keyedMedia(extra) })
		assert.equal(result.status, 'unavailable', JSON.stringify(extra))
		assert.equal(result.reason, 'missing-media-location', JSON.stringify(extra))
	}
})

test('HB-633 add. 5: an invalid directPath is dropped so the valid url is what the host downloads', () => {
	const result = inspectMediaDownload({
		imageMessage: keyedMedia({ directPath: 'relative/path', url: 'https://mmg.whatsapp.net/x' })
	})
	assert.equal(result.status, 'ready')
	assert.equal(result.media.url, 'https://mmg.whatsapp.net/x')
	assert.equal(result.media.directPath, undefined, 'the invalid directPath does not shadow the url')
})

test('HB-633 add. 5: a valid directPath beside an invalid url is ready on the directPath alone', () => {
	const result = inspectMediaDownload({
		imageMessage: keyedMedia({ directPath: '/mms/image/x', url: 'https://evil.example.test/x' })
	})
	assert.equal(result.status, 'ready')
	assert.equal(result.media.directPath, '/mms/image/x')
	assert.equal(result.media.url, undefined)
})

test('HB-633 add. 5: a sound sticker whose sticker half locates off-allowlist falls to the valid audio half', () => {
	const result = inspectMediaDownload({
		content: {
			stickerAudio: {
				sticker: keyedMedia({ url: 'https://evil.example.test/s', mimetype: 'image/webp' }),
				audio: keyedMedia({ url: 'https://mmg.whatsapp.net/a', mimetype: 'audio/ogg; codecs=opus' })
			}
		}
	})
	assert.equal(result.status, 'ready')
	assert.equal(result.mediaType, 'audio')
})

// ---- HB-984 add. 1: product.image ----------------------------------------------------

test('HB-984 add. 1: a complete product image is ready as media type product', () => {
	const message = {
		content: {
			product: { productId: 'P1', title: 'T', image: keyedMedia({ url: 'https://mmg.whatsapp.net/p' }) }
		}
	}
	const result = inspectMediaDownload(message)
	assert.equal(result.status, 'ready')
	assert.equal(result.mediaType, 'product')
	assert.equal(result.media.url, 'https://mmg.whatsapp.net/p')
	assert.equal(getMediaType(message), 'product')
})

test('HB-984 add. 1 control: a product without a complete image stays missing-media', () => {
	for (const product of [
		{ productId: 'P1', title: 'T' },
		{ productId: 'P1', title: 'T', image: { url: 'https://mmg.whatsapp.net/p', mimetype: 'image/jpeg' } }
	]) {
		const message = { content: { product } }
		const result = inspectMediaDownload(message)
		assert.equal(result.status, 'unavailable')
		assert.equal(result.reason, 'missing-media')
		assert.equal(getMediaType(message), undefined)
	}

	const image = { content: { image: keyedMedia({ url: 'https://mmg.whatsapp.net/i' }) } }
	assert.equal(inspectMediaDownload(image).mediaType, 'image')
	assert.equal(getMediaType(image), 'image')
})

// ---- HB-853 add. 4: view-once usable credentials --------------------------------------

const viewOnceMsg = (imageExtra = {}, envelope = {}) => ({
	id: 'VO1',
	chatId: '628111@s.whatsapp.net',
	from: '628222@s.whatsapp.net',
	fromMe: false,
	timestamp: 1_700_000_000_000,
	viewOnce: 'v2',
	...envelope,
	content: {
		image: {
			url: 'https://mmg.whatsapp.net/vo1',
			mimetype: 'image/jpeg',
			fileSha256: new Uint8Array(32).fill(5),
			fileEncSha256: new Uint8Array(32).fill(6),
			mediaKey: new Uint8Array(32).fill(7),
			...imageExtra
		}
	}
})

test('HB-853 add. 4: wrong-length hashes and off-allowlist locators are not usable credentials', () => {
	assert.equal(hasUsableMediaCredentials(viewOnceMsg()), true, 'control: the complete copy is usable')
	assert.equal(hasUsableMediaCredentials(viewOnceMsg({ fileSha256: new Uint8Array(16).fill(5) })), false)
	assert.equal(hasUsableMediaCredentials(viewOnceMsg({ fileEncSha256: new Uint8Array(33).fill(6) })), false)
	assert.equal(hasUsableMediaCredentials(viewOnceMsg({ url: 'https://evil.example.test/x' })), false)
	assert.equal(hasUsableMediaCredentials(viewOnceMsg({ url: undefined, directPath: 'relative/path' })), false)
	assert.equal(isSufficientStoredMessage(viewOnceMsg({ fileSha256: new Uint8Array(16).fill(5) })), false)
	assert.equal(isSufficientStoredMessage(viewOnceMsg()), true)
})

test('HB-853 add. 4: a bad-hash copy does not evict the good copy, and recovery serves the good one', async () => {
	const requests = []
	const downloader = new ViewOnceDownloader(async (request) => {
		requests.push(request)
		return new Uint8Array([4, 2])
	})
	downloader.recentMessages.remember(viewOnceMsg())
	const bad = viewOnceMsg({ fileSha256: new Uint8Array(16).fill(5) })
	downloader.onPlaceholderResend(bad)
	const stored = downloader.recentMessages.get('628111@s.whatsapp.net', 'VO1')
	assert.equal(stored.content.image.fileSha256.length, 32, 'the good copy survived the resend')
	const result = await downloader.downloadViewOnce(bad)
	assert.deepEqual([...result.data], [4, 2])
	assert.equal(requests[0].fileSha256.length, 32, 'the recovered 32-byte hash drives the download')
})

test('HB-853 add. 4: without a remembered copy a wrong-length hash is dropped, not forwarded to the port', async () => {
	const requests = []
	const downloader = new ViewOnceDownloader(async (request) => {
		requests.push(request)
		return new Uint8Array([1])
	})
	const result = await downloader.downloadViewOnce(viewOnceMsg({ fileSha256: new Uint8Array(16).fill(5) }))
	assert.deepEqual([...result.data], [1])
	assert.equal(requests[0].fileSha256, undefined, 'the wrong-length hash never reaches the port')
	assert.equal(requests[0].fileEncSha256.length, 32)
})

test('HB-853 add. 4: an off-allowlist url alone fails as no-locator, not as a port refusal', async () => {
	let portCalls = 0
	const downloader = new ViewOnceDownloader(async () => {
		portCalls += 1
		return new Uint8Array([1])
	})
	await assert.rejects(
		() => downloader.downloadViewOnce(viewOnceMsg({ url: 'https://evil.example.test/x' })),
		hasCode('runtime/view-once-no-locator')
	)
	assert.equal(portCalls, 0)
})

// ---- HB-974 add. 1 + HB-998: PhotoReactions --------------------------------------------

// HB-1037 addendum 2 fixture amendment: a real VP8L container.
const webpBytes = () => new Uint8Array(Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex'))

const REACTION_KEY = { chat: '628123@s.whatsapp.net', id: 'MSG1' }
const completeDescriptor = (extra = {}) => ({
	url: 'https://mmg.whatsapp.net/s',
	mimetype: 'image/webp',
	// HB-957 addendum 2 fixture amendment: the hash of the
	// bytes the port receives (webpBytes() is deterministic).
	fileSha256: sha256(webpBytes()),
// Batch 3.0.25 amendment (item 76): the enc hash is the
// one this mediaKey produces over the uploaded bytes.
	fileEncSha256: computeMediaEncSha256(KEY, 'sticker', webpBytes()),
	mediaKey: KEY,
	mediaKeyTimestamp: 1_700_000_000,
	...extra
})

test('HB-974 add. 1: descriptors the encoder would refuse are refused at prepare and never cached', async () => {
	const variants = [
		completeDescriptor({ fileSha256: new Uint8Array(16).fill(3) }),
		completeDescriptor({ fileEncSha256: new Uint8Array(16).fill(4) }),
		completeDescriptor({ mediaKey: new Uint8Array(16).fill(9) }),
		completeDescriptor({ mimetype: undefined }),
		completeDescriptor({ mimetype: '' }),
		completeDescriptor({ mediaKeyTimestamp: -5 })
	]
	for (const descriptor of variants) {
		let uploadCalls = 0
		const reactions = new PhotoReactions({
			upload: async () => {
				uploadCalls += 1
				return descriptor
			},
			send: async () => {},
			sleep: async () => {}
		})
		await assert.rejects(
			() => reactions.sendStickerReaction(REACTION_KEY, webpBytes()),
			hasCode('runtime/photo-reaction-invalid-upload')
		)
		assert.equal(reactions.cachedUploads, 0, 'the unencodable descriptor was not cached')
		await assert.rejects(
			() => reactions.sendStickerReaction(REACTION_KEY, webpBytes()),
			hasCode('runtime/photo-reaction-invalid-upload')
		)
		assert.equal(uploadCalls, 2, 'the retry uploads again instead of reusing a poisoned entry')
		reactions.dispose()
	}
})

test('HB-974 add. 1 control: a complete descriptor is cached and reused', async () => {
	let uploadCalls = 0
	const reactions = new PhotoReactions({
		upload: async () => {
			uploadCalls += 1
			return completeDescriptor()
		},
		send: async () => {},
		sleep: async () => {}
	})
	await reactions.sendStickerReaction(REACTION_KEY, webpBytes())
	await reactions.sendStickerReaction(REACTION_KEY, webpBytes())
	assert.equal(uploadCalls, 1)
	assert.equal(reactions.cachedUploads, 1)
	reactions.dispose()
})

test('HB-998: two concurrent sends of the same sticker share one upload', async () => {
	let uploadCalls = 0
	let releaseUpload
	const gate = new Promise((resolve) => {
		releaseUpload = resolve
	})
	const sentUrls = []
	const reactions = new PhotoReactions({
		upload: async () => {
			uploadCalls += 1
			await gate
			return completeDescriptor({ url: `https://mmg.whatsapp.net/u${uploadCalls}` })
		},
		send: async (chat, content) => {
			sentUrls.push(content.sticker.url)
		},
		sleep: async () => {}
	})
	const first = reactions.sendStickerReaction(REACTION_KEY, webpBytes())
	const second = reactions.sendStickerReaction(REACTION_KEY, webpBytes())
	await sleep(20)
	assert.equal(uploadCalls, 1, 'the second prepare joined the in-flight upload instead of starting its own')
	releaseUpload()
	await Promise.all([first, second])
	assert.deepEqual(sentUrls, ['https://mmg.whatsapp.net/u1', 'https://mmg.whatsapp.net/u1'])
	assert.equal(reactions.cachedUploads, 1)
	// Sequential control: the cache serves the next send.
	await reactions.sendStickerReaction(REACTION_KEY, webpBytes())
	assert.equal(uploadCalls, 1)
	reactions.dispose()
})

test('HB-998: a failed shared upload clears the in-flight entry so a retry uploads again', async () => {
	let uploadCalls = 0
	const reactions = new PhotoReactions({
		upload: async () => {
			uploadCalls += 1
			if (uploadCalls === 1) {
				throw new Error('upload host down')
			}

			return completeDescriptor()
		},
		send: async () => {},
		sleep: async () => {}
	})
	const settled = await Promise.allSettled([
		reactions.sendStickerReaction(REACTION_KEY, webpBytes()),
		reactions.sendStickerReaction(REACTION_KEY, webpBytes())
	])
	assert.equal(uploadCalls, 1, 'both concurrent sends shared the failing upload')
	assert.ok(settled.every((entry) => entry.status === 'rejected'))
	await reactions.sendStickerReaction(REACTION_KEY, webpBytes())
	assert.equal(uploadCalls, 2, 'the retry uploads again')
	reactions.dispose()
})

// ---- HB-878 add. 7: music allowlist port ------------------------------------------------

test('HB-878 add. 7: an allowlisted music host on a non-default port is not allowed', () => {
	const allow = ['music.example.test']
	assert.equal(isMusicHostAllowed('https://music.example.test/track', allow), true, 'control: no port')
	assert.equal(isMusicHostAllowed('https://music.example.test:8443/track', allow), false)
	assert.equal(isMusicHostAllowed('https://cdn.music.example.test:8443/track', allow), false)
	assert.throws(() => parseMusicUrlHost('https://music.example.test:8443/track'), hasCode('content/music-invalid-url'))
	assert.equal(parseMusicUrlHost('https://music.example.test/track'), 'music.example.test')
})

// ---- HB-676 add. 20: buildSoundSticker orphan promise ------------------------------------

const makeWebp = (total) => {
	const out = new Uint8Array(total)
	const enc = new TextEncoder()
	const setStr = (off, s) => out.set(enc.encode(s), off)
	const setU32 = (off, v) => new DataView(out.buffer).setUint32(off, v, true)
	setStr(0, 'RIFF')
	setU32(4, total - 8)
	setStr(8, 'WEBP')
	setStr(12, 'VP8L')
	// Batch 3.0.25 amendment (item 210): VP8L data carries a
	// byte past the 5-byte header; the XTRA chunk still starts
	// at 26 (no pad byte with an even payload).
	setU32(16, 6)
	out[20] = 0x2f
	setStr(26, 'XTRA')
	setU32(30, total - 26 - 8)
	return out
}


// HB-1041 addendum 2 (G50): sound-sticker audio is probed as
// Ogg/Opus before upload, so fixture audio is a real minimal
// stream instead of garbage bytes.
const oggAudio = (() => {
	const table = new Uint32Array(256)
	for (let i = 0; i < 256; i++) {
		let r = (i << 24) >>> 0
		for (let j = 0; j < 8; j++) {
			r = r & 0x80000000 ? ((r << 1) ^ 0x04c11db7) >>> 0 : (r << 1) >>> 0
		}
		table[i] = r >>> 0
	}
	const crc = (page) => {
		let c = 0
		for (let i = 0; i < page.length; i++) {
			c = (((c << 8) >>> 0) ^ table[((c >>> 24) & 0xff) ^ page[i]]) >>> 0
		}
		return c >>> 0
	}
	const page = (type, granule, seq, packet) => {
		const out = new Uint8Array(28 + packet.length)
		out.set([0x4f, 0x67, 0x67, 0x53], 0)
		out[5] = type
		const view = new DataView(out.buffer)
		view.setBigUint64(6, BigInt(granule), true)
		view.setUint32(14, 42, true)
		view.setUint32(18, seq, true)
		out[26] = 1
		out[27] = packet.length
		out.set(packet, 28)
		view.setUint32(22, crc(out), true)
		return out
	}
	const head = new Uint8Array(19)
	head.set([...'OpusHead'].map((c) => c.charCodeAt(0)), 0)
	head[8] = 1
	head[9] = 1
	new DataView(head.buffer).setUint32(12, 48000, true)
	const tags = new Uint8Array(16)
	tags.set([...'OpusTags'].map((c) => c.charCodeAt(0)), 0)
	return new Uint8Array([
		...page(0x02, 0, 0, head),
		...page(0x00, 0, 1, tags),
		...page(0x00, 960, 2, new Uint8Array([8, 1, 2, 3])),
		...page(0x04, 1920, 3, new Uint8Array([8, 2, 3, 4]))
	])
})()

test('HB-676 add. 20: a synchronously throwing second upload does not orphan the first upload promise', async () => {
	const unhandled = []
	const onUnhandled = (reason) => unhandled.push(reason)
	process.on('unhandledRejection', onUnhandled)
	try {
		let calls = 0
		const upload = (bytes, mediaType) => {
			calls += 1
			if (mediaType === 'sticker') {
				return new Promise((resolve, reject) => {
					setTimeout(() => reject(new Error('sticker-upload-network-failed')), 20)
				})
			}

			throw new Error('audio upload refused synchronously')
		}

		await assert.rejects(
			() => buildSoundSticker(upload, makeWebp(200), oggAudio),
			hasCode('service/sound-sticker-upload-failed')
		)
		assert.equal(calls, 2)
		await sleep(80)
		assert.deepEqual(unhandled, [], 'the first upload rejection was handled, not orphaned')
	} finally {
		process.off('unhandledRejection', onUnhandled)
	}
})

test('HB-676 add. 20 control: both uploads rejecting asynchronously still fails structured, no orphan', async () => {
	const unhandled = []
	const onUnhandled = (reason) => unhandled.push(reason)
	process.on('unhandledRejection', onUnhandled)
	try {
		const upload = async () => {
			throw new Error('upload host down')
		}

		await assert.rejects(
			() => buildSoundSticker(upload, makeWebp(200), oggAudio),
			hasCode('service/sound-sticker-upload-failed')
		)
		await sleep(30)
		assert.deepEqual(unhandled, [])
	} finally {
		process.off('unhandledRejection', onUnhandled)
	}
})

// ---- HB-987 + HB-990: history pipeline -----------------------------------------------------

const historyDoc = (syncType = 3, progress = 50) =>
	new ProtoWriter().varintField(1, syncType).varintField(5, 1).varintField(6, progress).finish()

const makeHistoryService = (options = {}) => {
	const bus = new TypedBus()
	const sets = []
	const statuses = []
	bus.on('messaging-history.set', (payload) => sets.push(payload))
	bus.on('messaging-history.status', (payload) => statuses.push(payload))
	const service = new HistorySyncService({ bus, ...options })
	return { sets, statuses, service }
}

test('HB-987: dispose during the chunk download emits nothing and arms no timer', async () => {
	let releaseDownload
	const gate = new Promise((resolve) => {
		releaseDownload = resolve
	})
	const { sets, statuses, service } = makeHistoryService({
		downloader: {
			downloadMedia: async () => {
				await gate
				return deflateSync(historyDoc())
			}
		},
		pausedTimeoutMs: 30
	})
	const pending = service.handleNotification({
		notification: { syncType: 3, chunkOrder: 1, directPath: '/hist', mediaKey: KEY },
		fromMe: true
	})
	await sleep(10)
	service.dispose()
	releaseDownload()
	assert.equal(await pending, false, 'the in-flight chunk is not processed after dispose')
	assert.deepEqual(sets, [], 'no messaging-history.set after dispose')
	await sleep(60)
	assert.deepEqual(statuses, [], 'no pause timer was re-armed after dispose')
})

test('HB-987 control: without dispose the same chunk is processed and emitted', async () => {
	const { sets, service } = makeHistoryService({
		downloader: { downloadMedia: async () => deflateSync(historyDoc()) }
	})
	const ok = await service.handleNotification({
		notification: { syncType: 3, chunkOrder: 1, directPath: '/hist', mediaKey: KEY },
		fromMe: true
	})
	assert.equal(ok, true)
	assert.equal(sets.length, 1)
	service.dispose()
})

/** A zlib stream inflating to 257 MiB of zeros (past the 256 MiB cap), built once for both bomb tests. */
let cachedBomb
const zeroBomb = () => {
	cachedBomb ??= deflateSync(new Uint8Array(257 * 1024 * 1024))
	return cachedBomb
}

test('HB-990: an inline history chunk inflating past the cap is refused as invalid-history-sync', async () => {
	const bomb = zeroBomb()
	assert.ok(bomb.length < 1024 * 1024, 'the compressed bomb is small; only the expansion is huge')
	const { sets, service } = makeHistoryService()
	await assert.rejects(
		() =>
			service.handleNotification({
				notification: { syncType: 3, chunkOrder: 1, initialHistBootstrapInlinePayload: bomb },
				fromMe: true
			}),
		hasCode('service/invalid-history-sync')
	)
	assert.deepEqual(sets, [])
	service.dispose()
})

test('HB-990: a downloaded history blob inflating past the cap is refused the same way', async () => {
	const bomb = zeroBomb()
	const { sets, service } = makeHistoryService({ downloader: { downloadMedia: async () => bomb } })
	await assert.rejects(
		() =>
			service.handleNotification({
				notification: { syncType: 3, chunkOrder: 1, directPath: '/hist', mediaKey: KEY },
				fromMe: true
			}),
		hasCode('service/invalid-history-sync')
	)
	assert.deepEqual(sets, [])
	service.dispose()
})

test('HB-990 control: a legitimate inline chunk still inflates and emits', async () => {
	const { sets, service } = makeHistoryService()
	const ok = await service.handleNotification({
		notification: { syncType: 3, chunkOrder: 1, initialHistBootstrapInlinePayload: deflateSync(historyDoc()) },
		fromMe: true
	})
	assert.equal(ok, true)
	assert.equal(sets.length, 1)
	service.dispose()
})
