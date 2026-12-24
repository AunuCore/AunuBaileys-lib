// fix314-f2-media.test.mjs — Batch F2 (3.0.14) regression tests:
// the getter/alias snapshot family across the media surfaces.
// - HB-1004 add. 1: photo-reaction target/distinct bytes, download
//   hash pair, and the newsletter flag were live caller objects
//   re-read after an await.
// - HB-988 add. 3: NEWSLETTER_MEDIA_PATH + BIZ_REQUIRED_KINDS were
//   mutable exports read live.
// - HB-1004 add. 8: sticker/sound bytes, RecentMessageStore alias,
//   view-once caption, media-inspect result, host service name.
// - HB-1004 add. 17: getter mediaType/newsletter/directPath/fetch,
//   inspect hash, link-preview thumbnail.
// - HB-1004 add. 21: getter recentMessages + upload descriptors.
// - HB-1004 add. 26: getter caption/url/mediaKey + inspect descent.
// - HB-1004 add. 31: getter array elements (carousel, mentions,
//   EXIF emojis) + host service name.
// - HB-1004 add. 38: remember retarget, sufficiency stub, recovered
//   base fields.
// - HB-676 add. 21: RecentMessageStore non-finite clock + the
//   delete-before-clock facet.
// - HB-759 add. 2: BoundedMap deferred rescue-write ping-pong
//   (the bounded-map facet; the signal-store facet is another
//   batch's area).
// - HB-1001: bindVoiceRecognition onInvalidTranscript validation
//   + overlong transcript routing.
// - HB-1004 add. 45: getter status/finalUrl/content-range on media
//   responses + Proxy length on the music allowlist.
//
// Fully offline: fake ports + fake fetches only.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { BIZ_REQUIRED_KINDS, kindStampsMessageSecret } from '../dist/esm/services/content.js'
import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { ServiceHost } from '../dist/esm/services/host.js'
import { buildSocialPreview } from '../dist/esm/services/link-preview.js'
import { MediaService, NEWSLETTER_MEDIA_PATH } from '../dist/esm/services/media.js'
import { getMediaType, inspectMediaDownload } from '../dist/esm/services/media-inspect.js'
import { ButtonBuilder, CarouselBuilder } from '../dist/esm/services/message-builder.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { PhotoReactions } from '../dist/esm/services/photo-reactions.js'
import { buildSoundSticker, computeSoundSha256 } from '../dist/esm/services/sound-sticker.js'
import { buildMusicAllowlist } from '../dist/esm/services/status-stickers.js'
import { buildSticker } from '../dist/esm/services/sticker.js'
import { buildStickerExifPayload } from '../dist/esm/services/sticker-exif.js'
import {
	RecentMessageStore,
	ViewOnceDownloader,
	extractViewOnceFromRawMessage,
	isSufficientStoredMessage
} from '../dist/esm/services/view-once-download.js'
import { VoiceWakePhraseStore, bindVoiceRecognition } from '../dist/esm/services/voice-wake.js'
import { BoundedMap } from '../dist/esm/store/bounded-map.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const sha256 = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
const KEY = new Uint8Array(32).fill(9)
const CHAT = '628111@s.whatsapp.net'

/** A getter that answers `good` for the first `n` reads, then `bad`. */
const flip = (obj, field, good, bad, n = 1) => {
	let reads = 0
	Object.defineProperty(obj, field, {
		enumerable: true,
		configurable: true,
		get() {
			reads += 1
			return reads <= n ? good : bad
		}
	})
	return obj
}

// ---- fake media port + fetch ---------------------------------------------------

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const mediaConnResult = (hosts, maxBytes) =>
	node('iq', { type: 'result' }, [
		node(
			'media_conn',
			{ auth: 'auth-token', ttl: '3600' },
			hosts.map((hostname) =>
				node('host', { hostname, ...(maxBytes ? { maxContentLengthBytes: String(maxBytes) } : {}) })
			)
		)
	])

class MediaFakePort {
	constructor(hosts = ['mmg.whatsapp.net'], maxBytes) {
		this.hosts = hosts
		this.maxBytes = maxBytes
	}

	sendNode() {}

	async query() {
		return mediaConnResult(this.hosts, this.maxBytes)
	}

	onNode() {
		return () => {}
	}

	creds() {
		return undefined
	}
}

const resp = ({ ok = true, status = 200, headers = {}, bodyBytes = new Uint8Array(0), url } = {}) => ({
	ok,
	status,
	headers: { get: (name) => headers[name.toLowerCase()] ?? null },
	body: null,
	arrayBuffer: async () => bodyBytes.buffer.slice(bodyBytes.byteOffset, bodyBytes.byteOffset + bodyBytes.byteLength),
	json: async () => JSON.parse(new TextDecoder().decode(bodyBytes)),
	...(url !== undefined ? { url } : {})
})

const uploadOk = () =>
	resp({ bodyBytes: new TextEncoder().encode(JSON.stringify({ direct_path: '/v/abc', url: 'https://mmg.whatsapp.net/v/abc' })) })

const plainRequest = (plain, extra = {}) => {
	const hash = sha256(plain)
	return { url: 'https://mmg.whatsapp.net/v/x', mediaType: 'image', fileSha256: hash, fileEncSha256: new Uint8Array(hash), ...extra }
}

// HB-1037 addendum 2 fixture amendment: real VP8L containers,
// distinct per fill value.
const webpBytes = (fill = 0) => vp8lWebP(10 + fill, 12)

const chunkBytes = (fourCC, data) => {
	const out = new Uint8Array(8 + data.length + (data.length % 2))
	for (let i = 0; i < 4; i++) {
		out[i] = fourCC.charCodeAt(i)
	}

	new DataView(out.buffer).setUint32(4, data.length, true)
	out.set(data, 8)
	return out
}

const vp8lWebP = (width, height) => {
	const bits = (width - 1) | ((height - 1) << 14)
	const data = new Uint8Array(6) /* batch 3.0.25 item 210: VP8L data byte past the header */
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, bits, true)
	const chunk = chunkBytes('VP8L', data)
	const out = new Uint8Array(12 + chunk.length)
	out.set([0x52, 0x49, 0x46, 0x46], 0)
	new DataView(out.buffer).setUint32(4, 4 + chunk.length, true)
	out.set([0x57, 0x45, 0x42, 0x50], 8)
	out.set(chunk, 12)
	return out
}

// HB-957 addendum 2 fixture amendment: the descriptor hash
// is the SHA-256 of the bytes handed to the port.
const descriptor = (bytes, extra = {}, mediaType = 'sticker') => ({
	url: 'https://mmg.whatsapp.net/s',
	mimetype: 'image/webp',
	fileSha256: sha256(bytes),
// Batch 3.0.25 amendment (item 76): the enc hash is the
// one this mediaKey produces over the uploaded bytes.
	fileEncSha256: computeMediaEncSha256(new Uint8Array(KEY), mediaType, bytes),
	mediaKey: new Uint8Array(KEY),
	mediaKeyTimestamp: 1_700_000_000,
	...extra
})

const viewOnceMsg = (overrides = {}, envelope = {}) => ({
	id: 'VO1',
	chatId: CHAT,
	from: '628222@s.whatsapp.net',
	fromMe: false,
	timestamp: 1_700_000_000_000,
	viewOnce: 'v2',
	...envelope,
	content: {
		image: {
			url: 'https://mmg.whatsapp.net/vo1',
			mimetype: 'image/jpeg',
			fileSha256: new Uint8Array(32),
			mediaKey: new Uint8Array(32).fill(7),
			caption: 'sekali lihat',
			...overrides
		}
	}
})

// ---- HB-1004 add. 1 --------------------------------------------------------------

test('HB-1004 add. 1: mutating the reaction key during prepare does not retarget the send', async () => {
	const sentTo = []
	const key = { chat: '628111@s.whatsapp.net', id: 'MSG1' }
	const reactions = new PhotoReactions({
		upload: async (bytes) => {
			key.chat = '628999@s.whatsapp.net'
			return descriptor(bytes)
		},
		send: async (chat) => {
			sentTo.push(chat)
		},
		sleep: async () => {}
	})
	await reactions.sendStickerReaction(key, webpBytes())
	assert.deepEqual(sentTo, ['628111@s.whatsapp.net'])
	reactions.dispose()
})

test('HB-1004 add. 1: mutating the second distinct sticker during the first prepare does not collapse it', async () => {
	const uploaded = []
	const first = webpBytes(1)
	const second = webpBytes(2)
	const reactions = new PhotoReactions({
		upload: async (bytes) => {
			uploaded.push(new Uint8Array(bytes))
			second.set(first)
			return descriptor(bytes, { url: `https://mmg.whatsapp.net/u${uploaded.length}` })
		},
		send: async () => {},
		sleep: async () => {}
	})
	await reactions.sendStickerReaction({ chat: CHAT, id: 'M1' }, [first, second])
	assert.equal(uploaded.length, 2, 'both distinct stickers uploaded')
	assert.notDeepEqual(uploaded[0], uploaded[1], 'the second upload is not a copy of the first')
	reactions.dispose()
})

test('HB-1004 add. 1: mutating the hash pair during the fetch does not accept a substituted blob', async () => {
	const plain = new TextEncoder().encode('the-real-plaintext')
	const substituted = new TextEncoder().encode('substituted-plaintext!')
	const request = plainRequest(plain)
	const fetch = async () => {
		const subHash = sha256(substituted)
		request.fileSha256.set(subHash)
		request.fileEncSha256.set(subHash)
		return resp({ headers: { 'content-length': String(substituted.length) }, bodyBytes: substituted })
	}
	const media = new MediaService(new MediaFakePort(), undefined, { fetch })
	await assert.rejects(() => media.downloadMedia(request), hasCode('service/media-hash-mismatch'))
})

test('HB-1004 add. 1: flipping the newsletter flag between attempts does not stamp the regular path', async () => {
	const urls = []
	const options = { mediaType: 'image', mediaKey: KEY }
	let calls = 0
	const fetch = async (url) => {
		urls.push(url)
		calls += 1
		if (calls === 1) {
			options.newsletter = true
			return resp({ ok: false, status: 503 })
		}

		return uploadOk()
	}
	const media = new MediaService(new MediaFakePort(['mmg.whatsapp.net', 'media.whatsapp.net']), undefined, { fetch })
	await media.uploadMedia(new Uint8Array([1, 2, 3]), options)
	assert.equal(urls.length, 2)
	assert.ok(urls[1].includes('/mms/image/'), urls[1])
	assert.ok(!urls[1].includes('server_thumb_gen'), urls[1])
})

// ---- HB-988 add. 3 ---------------------------------------------------------------

test('HB-988 add. 3: NEWSLETTER_MEDIA_PATH is frozen against re-pointing uploads', () => {
	assert.equal(Object.isFrozen(NEWSLETTER_MEDIA_PATH), true)
	assert.throws(() => {
		NEWSLETTER_MEDIA_PATH.image = '@evil.example.test/x'
	}, TypeError)
	assert.equal(NEWSLETTER_MEDIA_PATH.image, '/newsletter/newsletter-image')
})

test('HB-988 add. 3: deleting from the exported BIZ_REQUIRED_KINDS does not switch off the obligation', () => {
	assert.equal(kindStampsMessageSecret('buttons'), true)
	BIZ_REQUIRED_KINDS.delete('buttons')
	try {
		assert.equal(kindStampsMessageSecret('buttons'), true, 'the internal set still requires the stamp')
	} finally {
		BIZ_REQUIRED_KINDS.add('buttons')
	}
})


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

// ---- HB-1004 add. 8 --------------------------------------------------------------

test('HB-1004 add. 8: mutating sticker bytes during upload does not change the uploaded bytes', async () => {
	const source = vp8lWebP(64, 64)
	const original = new Uint8Array(source)
	let uploaded
	const built = await buildSticker(async (bytes) => {
		uploaded = new Uint8Array(bytes)
		source.fill(0xff)
		return descriptor(bytes)
	}, source)
	assert.deepEqual(uploaded, original)
	assert.deepEqual(built.bytes, original)
	assert.notEqual(built.bytes, source, 'returned bytes are not the caller buffer')
	assert.equal(built.info.width, 64)
})

test('HB-1004 add. 8: mutating audio during upload does not break the stamped sound hash', async () => {
	const audio = new Uint8Array(oggAudio)
	let uploadedAudio
	const built = await buildSoundSticker(
		async (bytes, mediaType) => {
			if (mediaType === 'audio') {
				uploadedAudio = new Uint8Array(bytes)
			}

			audio.fill(0xff)
			// Batch 3.0.25 amendment (item 76): the enc hash follows
			// the upload's own media type.
			return descriptor(bytes, {}, mediaType)
		},
		vp8lWebP(64, 64),
		audio
	)
	assert.equal(computeSoundSha256(uploadedAudio), built.soundSha256)
})

test('HB-1004 add. 8: RecentMessageStore neither aliases the remembered message nor the returned copy', () => {
	const store = new RecentMessageStore()
	const message = viewOnceMsg()
	store.remember(message)
	message.id = 'MUTATED'
	message.content.image.url = 'https://evil.example.test/x'
	message.content.image.mediaKey[0] = 99
	const got = store.get(CHAT, 'VO1')
	assert.equal(got.id, 'VO1')
	assert.equal(got.content.image.url, 'https://mmg.whatsapp.net/vo1')
	assert.equal(got.content.image.mediaKey[0], 7)
	got.content.image.mediaKey[0] = 42
	assert.equal(store.get(CHAT, 'VO1').content.image.mediaKey[0], 7, 'mutating a returned copy does not poison the store')
})

test('HB-1004 add. 8: the media-inspect result does not alias the input key/hash buffers', () => {
	const mediaKey = new Uint8Array(32).fill(5)
	const fileSha256 = new Uint8Array(32).fill(6)
	const result = inspectMediaDownload({
		imageMessage: { mediaKey, fileSha256, directPath: '/v/x', mimetype: 'image/jpeg' }
	})
	assert.equal(result.status, 'ready')
	mediaKey[0] = 99
	fileSha256[0] = 98
	assert.equal(result.media.mediaKey[0], 5)
	assert.equal(result.media.fileSha256[0], 6)
	assert.notEqual(result.media.mediaKey, mediaKey)
})

test('HB-1004 add. 8: renaming a registered service afterwards does not rename it in the host', async () => {
	const host = new ServiceHost()
	const service = { name: 'media', start: () => {}, dispose: () => {} }
	host.register(service)
	service.name = 'renamed'
	assert.throws(
		() => host.register({ name: 'media', start: () => {}, dispose: () => {} }),
		(err) => err.code === 'config/duplicate-service'
	)
	host.register({ name: 'renamed', start: () => {}, dispose: () => {} })
	await host.startAll()
	assert.equal(host.runningCount, 2)
	await host.disposeAll()
})

test('HB-1004 add. 8: mutating the caption during the view-once download does not swap it', async () => {
	const message = viewOnceMsg()
	const downloader = new ViewOnceDownloader(async () => {
		message.content.image.caption = 'swapped-caption'
		return new Uint8Array([1])
	})
	const result = await downloader.downloadViewOnce(message)
	assert.equal(result.caption, 'sekali lihat')
})

// ---- HB-1004 add. 17 -------------------------------------------------------------

test('HB-1004 add. 17: a mediaType getter flipping to bogus still derives image keys', async () => {
	let blob
	const uploadFetch = async (url, init) => {
		blob = new Uint8Array(init.body)
		return uploadOk()
	}
	const media = new MediaService(new MediaFakePort(), undefined, { fetch: uploadFetch })
	const plain = new Uint8Array([9, 8, 7, 6, 5])
	const options = flip({ mediaKey: KEY }, 'mediaType', 'image', 'bogus', 2)
	const uploaded = await media.uploadMedia(plain, options)
	assert.ok(blob.length > plain.length)
	const downloadFetch = async () => resp({ headers: { 'content-length': String(blob.length) }, bodyBytes: blob })
	const downloader = new MediaService(new MediaFakePort(), undefined, { fetch: downloadFetch })
	const out = await downloader.downloadMedia({
		url: 'https://mmg.whatsapp.net/v/abc',
		mediaType: 'image',
		mediaKey: uploaded.mediaKey,
		fileSha256: uploaded.fileSha256,
		fileEncSha256: uploaded.fileEncSha256
	})
	assert.deepEqual(out, plain, 'the blob decrypts as image — no false-success upload')
})

test('HB-1004 add. 17: a newsletter getter flipping true does not stamp the regular path', async () => {
	const urls = []
	const media = new MediaService(new MediaFakePort(), undefined, {
		fetch: async (url) => {
			urls.push(url)
			return uploadOk()
		}
	})
	const options = flip({ mediaType: 'image', mediaKey: KEY }, 'newsletter', false, true, 1)
	await media.uploadMedia(new Uint8Array([1]), options)
	assert.ok(urls[0].includes('/mms/image/'), urls[0])
	assert.ok(!urls[0].includes('server_thumb_gen'), urls[0])
})

test('HB-1004 add. 17: a directPath getter flipping to an authority injection stays on the media host', async () => {
	const plain = new TextEncoder().encode('direct-path-plain')
	const urls = []
	const media = new MediaService(new MediaFakePort(), undefined, {
		fetch: async (url) => {
			urls.push(url)
			return resp({ headers: { 'content-length': String(plain.length) }, bodyBytes: plain })
		}
	})
	const hash = sha256(plain)
	const request = flip(
		{ mediaType: 'image', fileSha256: hash, fileEncSha256: new Uint8Array(hash) },
		'directPath',
		'/v/good',
		'@evil.example.test/x',
		1
	)
	const out = await media.downloadMedia(request)
	assert.deepEqual(out, plain)
	assert.equal(new URL(urls[0]).hostname, 'mmg.whatsapp.net')
})

test('HB-1004 add. 17: a fetch getter flipping to a non-function does not fake an outage', async () => {
	const plain = new TextEncoder().encode('ctor-fetch-plain')
	const goodFetch = async () => resp({ headers: { 'content-length': String(plain.length) }, bodyBytes: plain })
	const options = flip({}, 'fetch', goodFetch, 'bogus', 1)
	const media = new MediaService(new MediaFakePort(), undefined, options)
	assert.deepEqual(await media.downloadMedia(plainRequest(plain)), plain)
})

test('HB-1004 add. 17: an inspect hash getter flipping to a plain object does not throw', () => {
	const digest = new Uint8Array(32).fill(3)
	const node = flip(
		{ mediaKey: new Uint8Array(32).fill(5), fileEncSha256: new Uint8Array(digest), directPath: '/v/x' },
		'fileSha256',
		digest,
		{ byteLength: 32 },
		1
	)
	const result = inspectMediaDownload({ imageMessage: node })
	assert.equal(result.status, 'ready')
	assert.deepEqual(result.media.fileSha256, digest)
})

test('HB-1004 add. 17: a jpegThumbnail getter flipping to empty still builds the preview', () => {
	// fix2122 (HB-957 addendum 13): jpegThumbnail bytes must prove a
	// readable JPEG frame, so the fixture is a real SOI+SOF0+EOI.
	const thumb = new Uint8Array([
		0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x10, 0x00, 0x10, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03,
		0x11, 0x01, 0xff, 0xd9
	])
	const input = flip({ text: 'hi', url: 'https://example.test/x' }, 'jpegThumbnail', thumb, new Uint8Array(0), 1)
	const built = buildSocialPreview(input)
	assert.deepEqual(built.content.extendedText.jpegThumbnail, thumb)
	assert.notEqual(built.content.extendedText.jpegThumbnail, thumb)
})

// ---- HB-1004 add. 21 -------------------------------------------------------------

test('HB-1004 add. 21: a recentMessages getter flipping to a plain object is refused or snapshotted', async () => {
	const store = new RecentMessageStore()
	const options = flip({}, 'recentMessages', store, {}, 1)
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([1]), options)
	assert.equal(downloader.recentMessages, store, 'the validated instance is the stored one')
	const result = await downloader.downloadViewOnce(viewOnceMsg())
	assert.deepEqual([...result.data], [1])
})

test('HB-1004 add. 21: a sticker descriptor url getter flipping to a number uses the validated snapshot', async () => {
	const built = await buildSticker(async (bytes) => flip(descriptor(bytes), 'url', 'https://mmg.whatsapp.net/s', 42, 1), vp8lWebP(64, 64))
	assert.equal(built.sticker.url, 'https://mmg.whatsapp.net/s')
})

test('HB-1004 add. 21: a sound descriptor mediaKey getter flipping to a string uses the validated snapshot', async () => {
	const built = await buildSoundSticker(
		// Batch 3.0.25 amendment (item 76): per-type enc hash.
		async (bytes, mediaType) => flip(descriptor(bytes, {}, mediaType), 'mediaKey', new Uint8Array(KEY), 'bogus-key', 1),
		vp8lWebP(64, 64),
		oggAudio
	)
	assert.deepEqual(built.sticker.mediaKey, KEY)
	assert.deepEqual(built.audio.mediaKey, KEY)
})

// ---- HB-1004 add. 26 -------------------------------------------------------------

test('HB-1004 add. 26: a caption getter flipping to a number never yields a numeric caption', async () => {
	const message = viewOnceMsg()
	flip(message.content.image, 'caption', 'sekali', 42, 1)
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([1]))
	const result = await downloader.downloadViewOnce(message)
	assert.notEqual(typeof result.caption, 'number', 'caption is a string or absent, never the flipped number')
})

test('HB-1004 add. 26: a url getter flipping to empty never forwards an empty locator to the port', async () => {
	const message = viewOnceMsg()
	flip(message.content.image, 'url', 'https://mmg.whatsapp.net/vo1', '', 2)
	const requests = []
	const downloader = new ViewOnceDownloader(async (request) => {
		requests.push(request)
		return new Uint8Array([1])
	})
	// Either the snapshot gate refuses as no-locator, or the
	// remembered snapshot copy supplies the validated locator —
	// what must never happen is the pre-fix url: '' at the port.
	try {
		await downloader.downloadViewOnce(message)
		assert.equal(requests[0].url, 'https://mmg.whatsapp.net/vo1')
	} catch (err) {
		assert.equal(err.code, 'runtime/view-once-no-locator')
		assert.equal(requests.length, 0)
	}
})

test('HB-1004 add. 26: a mediaKey getter flipping to a string never forwards a bogus key to the port', async () => {
	const message = viewOnceMsg()
	flip(message.content.image, 'mediaKey', new Uint8Array(32).fill(7), 'bogus-key', 2)
	const requests = []
	const downloader = new ViewOnceDownloader(async (request) => {
		requests.push(request)
		return new Uint8Array([1])
	})
	try {
		await downloader.downloadViewOnce(message)
		assert.deepEqual(requests[0].mediaKey, new Uint8Array(32).fill(7))
	} catch (err) {
		assert.equal(err.code, 'runtime/view-once-key-missing')
		assert.equal(requests.length, 0)
	}
})

test('HB-1004 add. 26: an inspect descent getter flipping the inner message still classifies', () => {
	const inner = {
		// HB-982 add. 107: complete media carries its 32-byte digest.
		imageMessage: { mediaKey: new Uint8Array(32).fill(5), directPath: '/v/x', mimetype: 'image/jpeg', fileSha256: new Uint8Array(32).fill(6) }
	}
	const wrapper = flip({}, 'message', inner, 42, 1)
	const input = { viewOnceMessage: wrapper }
	const result = inspectMediaDownload(input)
	assert.equal(result.status, 'ready')
	assert.equal(result.mediaType, 'image')
	assert.equal(result.viewOnce, true)
	const wrapper2 = flip({}, 'message', inner, 42, 1)
	assert.equal(getMediaType({ viewOnceMessage: wrapper2 }), 'image')
})

// ---- HB-1004 add. 31 -------------------------------------------------------------

test('HB-1004 add. 31: a carousel card getter flipping to null still builds', () => {
	const card = new ButtonBuilder().setImage('https://example.test/card.jpg').setBody('Card').addReply('Select', 'c1').toCard()
	const cards = [card]
	let reads = 0
	Object.defineProperty(cards, '0', {
		enumerable: true,
		configurable: true,
		get() {
			reads += 1
			return reads <= 1 ? card : null
		}
	})
	const built = new CarouselBuilder().setBody('Choose').addCard(cards).build()
	assert.equal(built.content.interactive.cards.length, 1)
})

test('HB-1004 add. 31: a mentions getter flipping to a number uses the validated snapshot', async () => {
	const mentions = ['628111@s.whatsapp.net']
	let reads = 0
	Object.defineProperty(mentions, '0', {
		enumerable: true,
		configurable: true,
		get() {
			reads += 1
			return reads <= 1 ? '628111@s.whatsapp.net' : 42
		}
	})
	const built = await buildSticker(async (bytes) => descriptor(bytes), vp8lWebP(64, 64), { mentions })
	assert.deepEqual(built.sticker.mentions, ['628111@s.whatsapp.net'])
})

test('HB-1004 add. 31: an EXIF emojis getter flipping to a number publishes the validated snapshot', () => {
	const emojis = ['x']
	let reads = 0
	Object.defineProperty(emojis, '0', {
		enumerable: true,
		configurable: true,
		get() {
			reads += 1
			return reads <= 1 ? 'x' : 42
		}
	})
	const payload = new TextDecoder().decode(buildStickerExifPayload({ packName: 'p', emojis }))
	assert.ok(payload.includes('"emojis":["x"]'), payload)
	assert.ok(!payload.includes('[42]'), payload)
})

test('HB-1004 add. 31: a service name getter flipping to an existing name cannot duplicate it', async () => {
	const host = new ServiceHost()
	host.register({ name: 'media', start: () => {}, dispose: () => {} })
	const sneaky = flip({ start: () => {}, dispose: () => {} }, 'name', 'media2', 'media', 1)
	host.register(sneaky)
	assert.throws(
		() => host.register({ name: 'media2', start: () => {}, dispose: () => {} }),
		(err) => err.code === 'config/duplicate-service',
		'the snapshot name media2 is what was registered'
	)
	await host.startAll()
	assert.equal(host.runningCount, 2)
	await host.disposeAll()
})

// ---- HB-1004 add. 38 -------------------------------------------------------------

test('HB-1004 add. 38: a remember id getter flipping to a victim id does not retarget the entry', () => {
	const store = new RecentMessageStore()
	store.remember(viewOnceMsg({}, { id: 'VICTIM' }))
	const evil = flip(viewOnceMsg(), 'id', 'M2', 'VICTIM', 1)
	store.remember(evil)
	assert.equal(store.get(CHAT, 'M2')?.id, 'M2')
	assert.equal(store.get(CHAT, 'VICTIM')?.id, 'VICTIM', 'the victim entry was not overwritten')
	assert.equal(store.size, 2)
})

test('HB-1004 add. 38: a sufficiency content getter flipping past a stub stays insufficient', () => {
	const message = flip({ id: 'S1', chatId: CHAT }, 'content', {}, { text: 'hi' }, 1)
	assert.equal(isSufficientStoredMessage(message), false)
	assert.equal(isSufficientStoredMessage({ content: { text: 'hi' } }), true, 'control: real text content is sufficient')
	assert.equal(isSufficientStoredMessage({ content: {} }), false, 'control: plain stub is insufficient')
})

test('HB-1004 add. 38: a recovered base id getter flipping to a number keeps the validated id', () => {
	const raw = buildMessageProto(
		{
			image: {
				url: 'https://mmg.whatsapp.net/raw1',
				mimetype: 'image/jpeg',
				fileSha256: new Uint8Array(32).fill(3),
				mediaKey: new Uint8Array(32).fill(9),
				caption: 'dari byte mentah'
			}
		},
		{ viewOnce: 'v2' }
	)
	const base = flip(
		{ chatId: CHAT, from: '628222@s.whatsapp.net', fromMe: false, timestamp: 1_700_000_000_000 },
		'id',
		'RAW2',
		42,
		1
	)
	const recovered = extractViewOnceFromRawMessage(raw, base)
	assert.equal(recovered.id, 'RAW2')
	assert.equal(typeof recovered.from, 'string')
})

// ---- HB-676 add. 21 --------------------------------------------------------------

test('HB-676 add. 21: a NaN clock fails closed and a failed remember keeps the old entry', () => {
	let reading = 1_000
	const store = new RecentMessageStore({ ttlMs: 500, now: () => reading })
	store.remember(viewOnceMsg())
	reading = Number.NaN
	assert.throws(() => store.remember(viewOnceMsg()), hasCode('runtime/recent-store-clock-failed'))
	reading = 1_100
	assert.equal(store.get(CHAT, 'VO1')?.id, 'VO1', 'the good copy survived the failed remember')
	reading = Number.POSITIVE_INFINITY
	assert.throws(() => store.get(CHAT, 'VO1'), hasCode('runtime/recent-store-clock-failed'))
})

test('HB-676 add. 21: a throwing clock on remember does not delete the old entry', () => {
	let failClock = false
	const store = new RecentMessageStore({
		now: () => {
			if (failClock) {
				throw new Error('clock boom')
			}

			return 1_000
		}
	})
	store.remember(viewOnceMsg())
	failClock = true
	assert.throws(() => store.remember(viewOnceMsg()), hasCode('runtime/recent-store-clock-failed'))
	failClock = false
	assert.equal(store.get(CHAT, 'VO1')?.id, 'VO1')
})

// ---- HB-759 add. 2 (BoundedMap facet) ---------------------------------------------

test('HB-759 add. 2: a deferred rescue write does not ping-pong BoundedMap evictions', async () => {
	let notifications = 0
	let rescues = 0
	const map = new BoundedMap({
		maxEntries: 2,
		onEvict: (key, value) => {
			notifications += 1
			if (rescues < 12) {
				rescues += 1
				queueMicrotask(() => map.set(key, value))
			}
		}
	})
	map.set('a', 1)
	map.set('b', 2)
	map.set('c', 3)
	await new Promise((resolve) => setTimeout(resolve, 20))
	assert.equal(notifications, 1, 'only the first eviction batch is notified')
	assert.ok(map.size <= 2)
})

test('HB-759 add. 2: suppression lifts for a fresh key and after a set that fits', async () => {
	const notified = []
	const map = new BoundedMap({
		maxEntries: 2,
		onEvict: (key, value) => {
			notified.push(key)
			queueMicrotask(() => map.set(key, value))
		}
	})
	map.set('a', 1)
	map.set('b', 2)
	map.set('c', 3)
	await new Promise((resolve) => setTimeout(resolve, 20))
	assert.deepEqual(notified, ['a'])
	map.set('fresh', 9)
	assert.ok(notified.length >= 2, 'a fresh over-cap set is notified again')
})

// ---- HB-1001 ---------------------------------------------------------------------

test('HB-1001: a non-function onInvalidTranscript is refused at bind', () => {
	const store = new VoiceWakePhraseStore()
	store.setVoiceWakePhrase('scope1', 'halo')
	assert.throws(
		() =>
			bindVoiceRecognition(
				{ subscribe: () => () => {} },
				{ scope: 'scope1', store, onWake: () => {}, onInvalidTranscript: 'bogus' }
			),
		hasCode('voice/invalid-input')
	)
})

test('HB-1001: an overlong transcript routes to onInvalidTranscript instead of throwing', () => {
	const store = new VoiceWakePhraseStore()
	store.setVoiceWakePhrase('scope1', 'halo')
	let handler
	const invalid = []
	let wakes = 0
	const binding = bindVoiceRecognition(
		{
			subscribe: (h) => {
				handler = h
				return () => {}
			}
		},
		{
			scope: 'scope1',
			store,
			onWake: () => {
				wakes += 1
			},
			onInvalidTranscript: (value) => invalid.push(value)
		}
	)
	handler('x'.repeat(70_000))
	assert.equal(invalid.length, 1)
	assert.equal(wakes, 0)
	handler('halo dunia')
	assert.equal(wakes, 1, 'control: a normal matching transcript still wakes')
	binding.dispose()
})

// ---- HB-1004 add. 45 -------------------------------------------------------------

test('HB-1004 add. 45: a redirect status getter flipping 302 to 307 does not replay the upload POST', async () => {
	const calls = []
	const fetch = async (url, init) => {
		calls.push(init.method)
		if (calls.length === 1) {
			return flip(resp({ ok: false, status: 302, headers: { location: 'https://mmg.whatsapp.net/v/up' } }), 'status', 302, 307, 1)
		}

		return uploadOk()
	}
	const media = new MediaService(new MediaFakePort(), undefined, { fetch })
	await assert.rejects(() => media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image' }), hasCode('service/upload-failed'))
	assert.deepEqual(calls, ['POST'], 'the method-rewrite redirect is refused, not replayed')
})

test('HB-1004 add. 45: a download status getter flipping 206 to 200 does not accept a partial segment', async () => {
	const plain = new TextEncoder().encode('partial-blob-bytes')
	const fetch = async () =>
		flip(resp({ ok: false, status: 206, headers: { 'content-length': String(plain.length) }, bodyBytes: plain }), 'status', 206, 200, 2)
	const media = new MediaService(new MediaFakePort(), undefined, { fetch })
	await assert.rejects(() => media.downloadMedia(plainRequest(plain)), hasCode('service/download-failed'))
})

test('HB-1004 add. 45: a response.url getter flipping hosts does not swap the serving-host cap', async () => {
	const plain = new Uint8Array(100).fill(7)
	const fetch = async () =>
		flip(
			resp({ headers: { 'content-length': '100' }, bodyBytes: plain }),
			'url',
			'https://mmg.whatsapp.net/v/x',
			'https://evil.example.test/x',
			1
		)
	const media = new MediaService(new MediaFakePort(['mmg.whatsapp.net'], 10), undefined, { fetch })
	await media.refreshMediaConn()
	await assert.rejects(() => media.downloadMedia(plainRequest(plain)), hasCode('service/media-too-large'))
})

test('HB-1004 add. 45: a Proxy length flipping past the music allowlist cap is refused', () => {
	const hosts100 = Array.from({ length: 100 }, (_, i) => `h${i}.example.test`)
	let lengthReads = 0
	const proxy = new Proxy(hosts100, {
		get(target, prop, receiver) {
			if (prop === 'length') {
				lengthReads += 1
				return lengthReads <= 2 ? 1 : target.length
			}

			return Reflect.get(target, prop, receiver)
		}
	})
	// HB-982 addendum 63: the walk is what the cap binds —
	// 100 distinct hosts refuse however the length lies
	// (pre-fix the pinned length returned 100 entries).
	assert.throws(() => buildMusicAllowlist(proxy), (err) => err.code === 'content/music-invalid-allowlist')
	assert.deepEqual(buildMusicAllowlist(Array.from({ length: 100 }, () => 'a.example.test')), ['a.example.test'], 'duplicates count once')
	assert.deepEqual(buildMusicAllowlist(['a.example.test', 'b.example.test']), ['a.example.test', 'b.example.test'], 'control')
})

test('HB-1004 add. 45: a content-range getter flipping null to valid does not validate a 206', async () => {
	const plain = new TextEncoder().encode('segment-bytes-0123456789')
	let rangeReads = 0
	const fetch = async () => {
		const response = resp({ ok: false, status: 206, bodyBytes: plain })
		response.headers = {
			get: (name) => {
				if (name !== 'content-range') {
					return null
				}

				rangeReads += 1
				return rangeReads <= 1 ? null : `bytes 0-${plain.length - 1}/${plain.length}`
			}
		}
		return response
	}
	const media = new MediaService(new MediaFakePort(), undefined, { fetch })
	await assert.rejects(() => media.downloadMedia(plainRequest(plain)), hasCode('service/download-failed'))
})
