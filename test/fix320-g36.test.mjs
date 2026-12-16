// fix320-g36.test.mjs — batch 3.0.20 group G36 (run-2740, focus 5
// media) regressions: unguarded getter reads and re-extraction at
// the media sites, the view-once download port's synchronous
// throw, unwrapped sticker sender failures, the arrayBuffer
// getter burning the download resume budget, silently dropped
// custom upload hosts, descriptor guards looser than the
// encoder, the caller-allowed media url branch without the
// locator discipline, the sound sticker's fabricated animation
// flag, its aliased upload buffers, and ghost send targets
// landing uploads before the address verdict. Fully offline
// against fake ports.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { inspectMediaDownload } from '../dist/esm/services/media-inspect.js'
import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { MediaService } from '../dist/esm/services/media.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import { buildSoundSticker, computeSoundSha256, sendSoundSticker, stampSoundSha256IntoWebP } from '../dist/esm/services/sound-sticker.js'
import { buildSticker, sendSticker } from '../dist/esm/services/sticker.js'
import { readSoundSha256FromWebP, webpIsAnimated } from '../dist/esm/services/sticker-exif.js'
import { ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'

const KEY32 = new Uint8Array(32).fill(7)
const HASH32 = new Uint8Array(32).fill(9)
const USER_JID = '628123@s.whatsapp.net'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const isInvalidRequest = hasCode('service/invalid-request')

const settle = async (fn) => {
	try {
		return { ok: true, value: await fn() }
	} catch (error) {
		return { ok: false, error }
	}
}

const chunk = (fourCC, data) => {
	const out = new Uint8Array(8 + data.length + (data.length % 2))
	out.set([fourCC.charCodeAt(0), fourCC.charCodeAt(1), fourCC.charCodeAt(2), fourCC.charCodeAt(3)], 0)
	out[4] = data.length & 0xff
	out[5] = (data.length >>> 8) & 0xff
	out[6] = (data.length >>> 16) & 0xff
	out[7] = (data.length >>> 24) & 0xff
	out.set(data, 8)
	return out
}

const webpOf = (chunks) => {
	const bodyLength = chunks.reduce((sum, part) => sum + part.length, 0)
	const out = new Uint8Array(12 + bodyLength)
	out.set([0x52, 0x49, 0x46, 0x46], 0)
	const riffSize = 4 + bodyLength
	out[4] = riffSize & 0xff
	out[5] = (riffSize >>> 8) & 0xff
	out[6] = (riffSize >>> 16) & 0xff
	out[7] = (riffSize >>> 24) & 0xff
	out.set([0x57, 0x45, 0x42, 0x50], 8)
	let cursor = 12
	for (const part of chunks) {
		out.set(part, cursor)
		cursor += part.length
	}

	return out
}

const vp8lData = (w, h) => {
	const bits = ((w - 1) & 0x3fff) | (((h - 1) & 0x3fff) << 14)
	// Batch 3.0.25 amendment (item 210): VP8L data carries a
	// byte past the 5-byte header.
	return new Uint8Array([0x2f, bits & 0xff, (bits >>> 8) & 0xff, (bits >>> 16) & 0xff, (bits >>> 24) & 0xff, 0])
}

// Minimal VP8L WebP (canvas w x h, static).
const vp8lWebp = (w = 10, h = 12) => webpOf([chunk('VP8L', vp8lData(w, h))])

// Extended WebP carrying the VP8X animation flag and an ANIM chunk.
// HB-1037 addendum 3 fixture amendment: the frame rides
// inside an ANMF chunk, the coherent animated shape.
const animatedWebp = (w = 10, h = 12) => {
	const vp8x = new Uint8Array(10)
	vp8x[0] = 0x02
	vp8x[4] = (w - 1) & 0xff
	vp8x[5] = ((w - 1) >>> 8) & 0xff
	vp8x[6] = ((w - 1) >>> 16) & 0xff
	vp8x[7] = (h - 1) & 0xff
	vp8x[8] = ((h - 1) >>> 8) & 0xff
	vp8x[9] = ((h - 1) >>> 16) & 0xff
	const frame = new Uint8Array(16)
	frame[6] = (w - 1) & 0xff
	frame[7] = ((w - 1) >>> 8) & 0xff
	frame[8] = ((w - 1) >>> 16) & 0xff
	frame[9] = (h - 1) & 0xff
	frame[10] = ((h - 1) >>> 8) & 0xff
	frame[11] = ((h - 1) >>> 16) & 0xff
	return webpOf([chunk('VP8X', vp8x), chunk('ANIM', new Uint8Array(6)), chunk('ANMF', new Uint8Array([...frame, ...chunk('VP8L', vp8lData(w, h))]))])
}

// HB-1041 addendum 2 fixture amendment: sound-sticker
// audio is a complete Ogg/Opus stream, probed before it
// is stamped — garbage bytes no longer build.
const OGG_CRC_TABLE = (() => {
	const table = new Uint32Array(256)
	for (let i = 0; i < 256; i++) {
		let r = (i << 24) >>> 0
		for (let j = 0; j < 8; j++) {
			r = r & 0x80000000 ? ((r << 1) ^ 0x04c11db7) >>> 0 : (r << 1) >>> 0
		}

		table[i] = r >>> 0
	}

	return table
})()
const oggCrc = (page) => {
	let crc = 0
	for (let i = 0; i < page.length; i++) {
		crc = (((crc << 8) >>> 0) ^ OGG_CRC_TABLE[((crc >>> 24) & 0xff) ^ page[i]]) >>> 0
	}

	return crc >>> 0
}
const oggPage = (headerType, granule, seq, packet) => {
	const page = new Uint8Array(28 + packet.length)
	page.set([0x4f, 0x67, 0x67, 0x53], 0)
	page[5] = headerType
	const view = new DataView(page.buffer)
	view.setBigUint64(6, BigInt(granule), true)
	view.setUint32(14, 42, true)
	view.setUint32(18, seq, true)
	page[26] = 1
	page[27] = packet.length
	page.set(packet, 28)
	view.setUint32(22, oggCrc(page), true)
	return page
}
const oggStream = () => {
	const head = new Uint8Array(19)
	head.set([...'OpusHead'].map((c) => c.charCodeAt(0)), 0)
	head[8] = 1
	head[9] = 1
	head[10] = 0x38
	head[11] = 0x01
	new DataView(head.buffer).setUint32(12, 48000, true)
	const tags = new Uint8Array(16)
	tags.set([...'OpusTags'].map((c) => c.charCodeAt(0)), 0)
	const pages = [oggPage(0x02, 0, 0, head), oggPage(0x00, 0, 1, tags), oggPage(0x00, 1272, 2, new Uint8Array([8, 1, 2, 3])), oggPage(0x04, 2232, 3, new Uint8Array([8, 2, 3, 4]))]
	const out = new Uint8Array(pages.reduce((n, p) => n + p.length, 0))
	let at = 0
	for (const p of pages) {
		out.set(p, at)
		at += p.length
	}

	return out
}

// HB-957 addendum 2 fixture amendment: the descriptor hash
// is the SHA-256 of the bytes handed to the port.
// Batch 3.0.25 amendment (item 76): the enc hash is the
// one this mediaKey produces over the uploaded bytes.
const descriptor = (bytes, over = {}, mediaType = 'sticker') => ({
	url: 'https://mmg.whatsapp.net/v/sticker1',
	directPath: '/v/sticker1',
	fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()),
	fileEncSha256: computeMediaEncSha256(KEY32, mediaType, bytes),
	mediaKey: KEY32,
	...over
})

const mediaPort = () => ({
	query: async () => ({
		tag: 'iq',
		attrs: { type: 'result' },
		content: [{ tag: 'media_conn', attrs: { auth: 'auth1', ttl: '3600' }, content: [{ tag: 'host', attrs: { hostname: 'mmg.whatsapp.net' }, content: [] }] }]
	})
})

const voMessage = (over = {}) => ({
	id: 'MSG1',
	chatId: USER_JID,
	from: USER_JID,
	fromMe: false,
	timestamp: 1,
	content: { image: { mediaKey: KEY32, directPath: '/v/vo1', viewOnce: true, caption: 'hi' } },
	viewOnce: 'v2',
	...over
})

// ---- HB-1004 addendum 166: single-read getter guards at the media sites -------

test('HB-1004 addendum 166: findMedia stickerAudio/product return the completeness extraction (fix320-media-single-read-getter-guards)', () => {
	// Control: a complete stickerAudio classifies ready.
	// (The ready verdict requires the media hash beside the
	// key and locator — fix321 media-inspect envelope rules.)
	const control = inspectMediaDownload({
		stickerAudio: { sticker: { mediaKey: KEY32, directPath: '/v/s1', fileSha256: HASH32 }, audio: { mediaKey: KEY32, directPath: '/v/a1', fileSha256: HASH32 } }
	})
	assert.equal(control.status, 'ready')
	assert.equal(control.mediaType, 'sticker')

	// A mediaKey getter flipping to undefined on the second read
	// used to cancel the completeness findMedia had just proved,
	// because inspectMediaDownload re-extracted the half.
	let keyReads = 0
	const half = {
		directPath: '/v/s1',
		fileSha256: HASH32,
		get mediaKey() {
			keyReads += 1
			return keyReads === 1 ? KEY32 : undefined
		}
	}
	const flipped = inspectMediaDownload({ stickerAudio: { sticker: half, audio: { mediaKey: KEY32, directPath: '/v/a1', fileSha256: HASH32 } } })
	assert.equal(flipped.status, 'ready')
	assert.equal(flipped.mediaType, 'sticker')
	assert.equal(keyReads, 1)

	// Same for the product image: a directPath flipping to a
	// parent segment on re-read.
	let pathReads = 0
	const image = {
		mediaKey: KEY32,
		fileSha256: HASH32,
		get directPath() {
			pathReads += 1
			return pathReads === 1 ? '/v/p1' : '/..'
		}
	}
	const product = inspectMediaDownload({ product: { image } })
	assert.equal(product.status, 'ready')
	assert.equal(product.mediaType, 'product')
	assert.equal(pathReads, 1)
})

test('HB-1004 addendum 166: view-once identity/content reads and `in` probes are guarded (fix320-media-single-read-getter-guards)', async () => {
	const port = async () => new Uint8Array([1, 2, 3])

	// Control: a healthy view-once download resolves.
	const healthy = await new ViewOnceDownloader(port).downloadViewOnce(voMessage())
	assert.equal(healthy.type, 'image')
	assert.equal(healthy.data.length, 3)

	// A throwing chatId getter escaped raw from the store
	// lookup feeding rememberIfUseful. The guarded read now
	// treats the throw as unrememberable and the download
	// itself proceeds — the raw throw never escapes.
	const badChat = voMessage()
	Object.defineProperty(badChat, 'chatId', {
		get() {
			throw new Error('chatId boom')
		}
	})
	const badChatOutcome = await settle(() => new ViewOnceDownloader(port).downloadViewOnce(badChat))
	if (badChatOutcome.ok) {
		assert.equal(badChatOutcome.value.type, 'image')
		assert.equal(badChatOutcome.value.data.length, 3)
	} else {
		assert.ok(badChatOutcome.error instanceof KernelError, `expected a structured verdict, got ${badChatOutcome.error}`)
		assert.notEqual(badChatOutcome.error.message, 'chatId boom')
	}

	// A content getter flipping to throw on a later read escaped
	// raw from mediaOf; the outcome is now a download (through
	// the remembered copy) or a structured verdict, never the
	// raw throw.
	const lateMsg = voMessage()
	const realContent = lateMsg.content
	let contentReads = 0
	Object.defineProperty(lateMsg, 'content', {
		get() {
			contentReads += 1
			if (contentReads > 3) {
				throw new Error('late content boom')
			}

			return realContent
		}
	})
	const late = await settle(() => new ViewOnceDownloader(port).downloadViewOnce(lateMsg))
	if (late.ok) {
		assert.equal(late.value.type, 'image')
	} else {
		assert.ok(late.error instanceof KernelError, `expected a structured verdict, got ${late.error}`)
	}

	// A Proxy content whose has trap throws escaped raw from
	// the media-slot probe.
	const hasTrap = new Proxy({}, {
		has() {
			throw new Error('has boom')
		}
	})
	const trapMsg = voMessage({ content: hasTrap })
	delete trapMsg.viewOnce
	await assert.rejects(() => new ViewOnceDownloader(port).downloadViewOnce(trapMsg), hasCode('runtime/view-once-no-media'))

	// The placeholder-resend hook's deviceSentMessage probe.
	const resendContent = new Proxy(
		{ image: { mediaKey: KEY32, directPath: '/v/x', viewOnce: true } },
		{
			has() {
				throw new Error('has boom')
			}
		}
	)
	// The guarded probe schedules no resend and the raw
	// 'has boom' never escapes (a healthy message schedules 1).
	assert.equal(new ViewOnceDownloader(port).onPlaceholderResend(voMessage()), 1)
	assert.equal(new ViewOnceDownloader(port).onPlaceholderResend(voMessage({ content: resendContent })), 0)
})

test('HB-1004 addendum 166: uploadOptions, EXIF pack fields and the custom-host walk are guarded (fix320-media-single-read-getter-guards)', async () => {
	const upload = async (bytes, mediaType) => descriptor(bytes, {}, mediaType)

	await assert.rejects(
		() =>
			buildSticker(upload, vp8lWebp(), undefined, {
				get newsletter() {
					throw new Error('newsletter boom')
				}
			}),
		isInvalidRequest
	)
	await assert.rejects(
		() =>
			buildSoundSticker(upload, vp8lWebp(), new Uint8Array([1, 2, 3]), undefined, {
				get allowedUploadHosts() {
					throw new Error('hosts boom')
				}
			}),
		isInvalidRequest
	)

	// A throwing packName getter escaped raw from the EXIF writer.
	await assert.rejects(
		() =>
			buildSticker(upload, vp8lWebp(), {
				pack: {
					get packName() {
						throw new Error('packName boom')
					}
				}
			}),
		isInvalidRequest
	)

	// A throwing emoji element getter escaped raw from the walk.
	const evilEmojis = ['ok']
	Object.defineProperty(evilEmojis, '0', {
		get() {
			throw new Error('emoji boom')
		}
	})
	await assert.rejects(() => buildSticker(upload, vp8lWebp(), { pack: { emojis: evilEmojis } }), isInvalidRequest)

	// A throwing custom-host element getter escaped raw from
	// the MediaService constructor.
	const hosts = ['mmg.whatsapp.net']
	Object.defineProperty(hosts, '0', {
		get() {
			throw new Error('host boom')
		}
	})
	assert.throws(() => new MediaService(mediaPort(), undefined, { customUploadHosts: hosts }), isInvalidRequest)

	// Controls: healthy surfaces still build.
	const built = await buildSticker(upload, vp8lWebp(), { pack: { packName: 'Pack' } })
	assert.ok(built.protoBytes.length > 0)
})

// ---- HB-823 addendum 2: synchronous view-once download port throws -------------

test('HB-823 addendum 2: a synchronous view-once download port throw is wrapped (fix320-viewonce-download-sync-throw-wrap)', async () => {
	const syncThrower = () => {
		throw new Error('sync download boom')
	}
	await assert.rejects(() => new ViewOnceDownloader(syncThrower).downloadViewOnce(voMessage()), hasCode('runtime/view-once-download-failed'))

	const revoked = Proxy.revocable(function () {}, {})
	revoked.revoke()
	// HB-1004 addendum 235 (batch 3.0.23 item 100) amended this
	// expectation: a revoked callable now takes the same
	// structured verdict as a non-function at the verdict site
	// (construction), instead of passing typeof and failing as
	// a wrapped download failure.
	assert.throws(() => new ViewOnceDownloader(revoked.proxy), hasCode('runtime/view-once-invalid-options'))

	// Control: an async rejection keeps the same wrapped code.
	const asyncThrower = async () => {
		throw new Error('async download boom')
	}
	await assert.rejects(() => new ViewOnceDownloader(asyncThrower).downloadViewOnce(voMessage()), hasCode('runtime/view-once-download-failed'))

	// A structured port failure keeps its own code.
	const structured = async () => {
		throw new KernelError('service/download-failed', 'host down')
	}
	await assert.rejects(() => new ViewOnceDownloader(structured).downloadViewOnce(voMessage()), hasCode('service/download-failed'))
})

// ---- HB-676 addendum 86: sticker sender failures are wrapped -------------------

test('HB-676 addendum 86: sendSticker/sendSoundSticker wrap sender failures (fix320-sticker-sender-failure-wrap)', async () => {
	const upload = async (bytes, mediaType) => descriptor(bytes, {}, mediaType)
	const syncSender = {
		send: () => {
			throw new Error('sync send boom')
		}
	}
	const asyncSender = {
		send: async () => {
			throw new Error('async send boom')
		}
	}

	await assert.rejects(() => sendSticker(syncSender, USER_JID, vp8lWebp(), upload), hasCode('service/sticker-send-failed'))
	await assert.rejects(() => sendSticker(asyncSender, USER_JID, vp8lWebp(), upload), hasCode('service/sticker-send-failed'))
	await assert.rejects(() => sendSoundSticker(syncSender, USER_JID, vp8lWebp(), oggStream(), upload), hasCode('service/sound-sticker-send-failed'))
	await assert.rejects(() => sendSoundSticker(asyncSender, USER_JID, vp8lWebp(), oggStream(), upload), hasCode('service/sound-sticker-send-failed'))

	// HB-1004 addendum 218 (batch 3.0.23 item 72) amended this
	// expectation: a revoked send function now takes the
	// non-function sender verdict at the pin site instead of
	// passing typeof and failing as a wrapped send failure.
	const revoked = Proxy.revocable(function () {}, {})
	revoked.revoke()
	await assert.rejects(() => sendSticker({ send: revoked.proxy }, USER_JID, vp8lWebp(), upload), hasCode('service/sticker-no-sender'))

	// A structured sender failure keeps its own code.
	const structuredSender = {
		send: async () => {
			throw new KernelError('messages/invalid-input', 'bad address')
		}
	}
	await assert.rejects(() => sendSticker(structuredSender, USER_JID, vp8lWebp(), upload), hasCode('messages/invalid-input'))
})

// ---- HB-676 addendum 87: the arrayBuffer getter guard --------------------------

test('HB-676 addendum 87: a throwing arrayBuffer getter refuses at once (fix320-media-arraybuffer-getter-guard)', async () => {
	const throwingFetch = (counter) => async () => {
		counter.fetches += 1
		return {
			ok: true,
			status: 200,
			json: async () => ({}),
			body: undefined,
			headers: { get: () => null },
			get arrayBuffer() {
				throw new Error('ab boom')
			}
		}
	}
	const absentFetch = (counter) => async () => {
		counter.fetches += 1
		return { ok: true, status: 200, json: async () => ({}), arrayBuffer: undefined, body: undefined, headers: { get: () => null } }
	}

	// Download: the raw throw used to burn the whole resume
	// budget (8 fetches); the structured refusal lands on the
	// first fetch, exactly like an absent method.
	const dlThrow = { fetches: 0 }
	const dlSvc = new MediaService(mediaPort(), undefined, { fetch: throwingFetch(dlThrow) })
	await assert.rejects(() => dlSvc.downloadMedia({ url: 'https://mmg.whatsapp.net/v/x1', mediaKey: KEY32, mediaType: 'image' }), hasCode('service/download-failed'))
	assert.equal(dlThrow.fetches, 1)

	const dlAbsent = { fetches: 0 }
	const dlAbsentSvc = new MediaService(mediaPort(), undefined, { fetch: absentFetch(dlAbsent) })
	await assert.rejects(() => dlAbsentSvc.downloadMedia({ url: 'https://mmg.whatsapp.net/v/x1', mediaKey: KEY32, mediaType: 'image' }), hasCode('service/download-failed'))
	assert.equal(dlAbsent.fetches, 1)

	// Upload: the raw throw masqueraded as a host outage
	// (service/upload-failed); the refusal is the terminal
	// invalid-response verdict an absent method earns.
	const upThrow = { fetches: 0 }
	const upSvc = new MediaService(mediaPort(), undefined, { fetch: throwingFetch(upThrow) })
	await assert.rejects(() => upSvc.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image' }), hasCode('service/invalid-response'))
	assert.equal(upThrow.fetches, 1)

	const upAbsent = { fetches: 0 }
	const upAbsentSvc = new MediaService(mediaPort(), undefined, { fetch: absentFetch(upAbsent) })
	await assert.rejects(() => upAbsentSvc.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image' }), hasCode('service/invalid-response'))
	assert.equal(upAbsent.fetches, 1)
})

// ---- HB-975 addendum 57: plain-hostname refusal for custom upload hosts --------

test('HB-975 addendum 57: metacharacter/overlong custom upload hosts are refused at construction (fix320-custom-upload-hosts-plain-refusal)', async () => {
	for (const bad of ['evil.example.test#@mmg.whatsapp.net', 'trusted.example@evil.example', 'x'.repeat(300) + '.whatsapp.net', 'up.example.test:8443', 'a b.example.test']) {
		assert.throws(() => new MediaService(mediaPort(), undefined, { customUploadHosts: [bad] }), isInvalidRequest, `host ${bad.slice(0, 40)} must be refused`)
	}

	// Controls: a plain host constructs, an empty entry keeps
	// its established skip, and duplicates collapse.
	assert.ok(new MediaService(mediaPort(), undefined, { customUploadHosts: ['up.example.test'] }))
	assert.ok(new MediaService(mediaPort(), undefined, { customUploadHosts: ['', 'up.example.test', 'up.example.test'] }))
	assert.throws(() => new MediaService(mediaPort(), undefined, { customUploadHosts: [42] }), isInvalidRequest)

	// A plain custom host is fetched first, normalised.
	const fetched = []
	const fetchFn = async (url) => {
		fetched.push(new URL(url).hostname)
		const payload = new TextEncoder().encode(JSON.stringify({ direct_path: '/v/up1', url: 'https://mmg.whatsapp.net/v/up1' }))
		return { ok: true, status: 200, json: async () => ({}), arrayBuffer: async () => payload.buffer, body: undefined, headers: { get: () => null } }
	}
	const svc = new MediaService(mediaPort(), undefined, { fetch: fetchFn, customUploadHosts: ['UP.Example.Test'] })
	const uploaded = await svc.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image' })
	assert.equal(uploaded.directPath, '/v/up1')
	assert.equal(fetched[0], 'up.example.test')
})

// ---- HB-974 addendum 27: descriptor url cap + mention domain -------------------

test('HB-974 addendum 27: sticker guards bind url length and mention domain before the encoder (fix320-sticker-descriptor-url-mention-domain)', async () => {
	let uploads = 0
	const countingUpload = async (bytes) => {
		uploads += 1
		return descriptor(bytes)
	}

	// A ghost mention used to land the upload and fail in the
	// encoder; the guard refuses it before any upload.
	uploads = 0
	await assert.rejects(() => buildSticker(countingUpload, vp8lWebp(), { mentions: ['abc'] }), isInvalidRequest)
	assert.equal(uploads, 0)

	uploads = 0
	await assert.rejects(() => buildSoundSticker(countingUpload, vp8lWebp(), new Uint8Array([1]), { mentions: ['abc@s.whatsapp.net'] }), isInvalidRequest)
	assert.equal(uploads, 0)

	// An overlong descriptor url earns this surface's verdict,
	// not the encoder's content/* code.
	const longUrl = 'https://mmg.whatsapp.net/v/' + 'a'.repeat(9000)
	await assert.rejects(() => buildSticker(async (bytes) => descriptor(bytes, { url: longUrl, directPath: undefined }), vp8lWebp()), isInvalidRequest)
	await assert.rejects(
		() =>
			buildSoundSticker(
				async (bytes, type) => (type === 'sticker' ? descriptor(bytes, { url: longUrl, directPath: undefined }) : descriptor(bytes)),
				vp8lWebp(),
				new Uint8Array([1])
			),
		isInvalidRequest
	)

	// Controls: a digit-user mention stands, and a url at the
	// exact cap stands while one past it falls.
	const ok = await buildSticker(countingUpload, vp8lWebp(), { mentions: [USER_JID] })
	assert.ok(ok.protoBytes.length > 0)
	const atCap = 'https://mmg.whatsapp.net/v/' + 'a'.repeat(8192 - 'https://mmg.whatsapp.net/v/'.length)
	const capped = await buildSticker(async (bytes) => descriptor(bytes, { url: atCap, directPath: undefined }), vp8lWebp())
	assert.equal(capped.sticker.url.length, 8192)
	await assert.rejects(() => buildSticker(async (bytes) => descriptor(bytes, { url: atCap + 'a', directPath: undefined }), vp8lWebp()), isInvalidRequest)
})

// ---- HB-982 addendum 89 + HB-878 addendum 18: caller-allowed url discipline ----

test('HB-982 addendum 89: the caller-allowed url branch carries the locator cap (fix320-caller-allowed-url-length-cap)', async () => {
	// Batch 3.0.26 amendment (item 27, HB-878 add. 26): a
	// caller-allowed url must carry its directPath (the
	// url's pathname) or the encoder refuses it as an
	// unrelayable locator — the fixture carries it so the
	// cap verdicts below stay the ones under test.
	const stickerContent = (url) => ({
		sticker: { url, directPath: new URL(url).pathname, mimetype: 'image/webp', fileSha256: HASH32, mediaKey: KEY32, fileLength: 10 }
	})
	const longUrl = 'https://media.example.test/v/' + 'a'.repeat(100000)
	assert.throws(() => buildMessageProto(stickerContent(longUrl), { allowedMediaHosts: ['media.example.test'] }), hasCode('content/invalid-locator'))

	// The cap is exact: 8192 stands, 8193 falls.
	const atCap = 'https://media.example.test/v/' + 'a'.repeat(8192 - 'https://media.example.test/v/'.length)
	assert.ok(buildMessageProto(stickerContent(atCap), { allowedMediaHosts: ['media.example.test'] }).length > 8192)
	assert.throws(() => buildMessageProto(stickerContent(atCap + 'a'), { allowedMediaHosts: ['media.example.test'] }), hasCode('content/invalid-locator'))

	// The sticker descriptor guard carries the same cap on the
	// explicit-host path.
	await assert.rejects(
		() => buildSticker(async (bytes) => descriptor(bytes, { url: longUrl, directPath: undefined }), vp8lWebp(), undefined, { allowedUploadHosts: ['media.example.test'] }),
		isInvalidRequest
	)
})

test('HB-878 addendum 18: the caller-allowed url branch refuses port and userinfo (fix320-caller-allowed-url-port-userinfo)', () => {
	// Item 27 amendment as above: carry the directPath so
	// the port/userinfo verdicts stay the ones under test.
	const stickerContent = (url) => ({
		sticker: { url, directPath: new URL(url).pathname, mimetype: 'image/webp', fileSha256: HASH32, mediaKey: KEY32, fileLength: 10 }
	})
	const options = { allowedMediaHosts: ['media.example.test'] }

	assert.throws(() => buildMessageProto(stickerContent('https://user:pass@media.example.test:8443/v/s1'), options), hasCode('content/invalid-locator'))
	assert.throws(() => buildMessageProto(stickerContent('https://media.example.test:8443/v/s1'), options), hasCode('content/invalid-locator'))
	assert.throws(() => buildMessageProto(stickerContent('https://user@media.example.test/v/s1'), options), hasCode('content/invalid-locator'))

	// Controls: a clean url on the listed host encodes; the
	// same url without the explicit list is refused.
	assert.ok(buildMessageProto(stickerContent('https://media.example.test/v/s1'), options).length > 0)
	assert.throws(() => buildMessageProto(stickerContent('https://media.example.test/v/s1')), hasCode('content/invalid-locator'))
})

// ---- HB-1041: the sound sticker animation probe --------------------------------

test('HB-1041: buildSoundSticker stamps the probed canvas and animation facts (fix320-sound-sticker-animation-probe)', async () => {
	const upload = async (bytes, mediaType) => descriptor(bytes, {}, mediaType)

	// A static sticker used to encode isAnimated:true with no
	// dimensions; the bytes say static, 10x12.
	const staticWebp = vp8lWebp(10, 12)
	assert.equal(webpIsAnimated(staticWebp), false)
	const builtStatic = await buildSoundSticker(upload, staticWebp, oggStream())
	assert.equal(builtStatic.sticker.isAnimated, undefined)
	assert.equal(builtStatic.sticker.width, 10)
	assert.equal(builtStatic.sticker.height, 12)
	assert.equal(builtStatic.content.stickerAudio.sticker.width, 10)
	assert.equal(builtStatic.content.stickerAudio.sticker.isAnimated, undefined)
	// HB-1041 addendum 1 fixture amendment: the wire form
	// now carries the probed canvas and marks field 13
	// only for a genuinely animated sticker, so the proto
	// round-trips the same facts the caller-side stamp
	// carries.
	const parsedStatic = parseMessageProto(builtStatic.protoBytes).content.stickerAudio.sticker
	assert.equal(parsedStatic.url, 'https://mmg.whatsapp.net/v/sticker1')
	assert.equal(parsedStatic.width, 10)
	assert.equal(parsedStatic.height, 12)
	assert.equal(parsedStatic.isAnimated, undefined)
	assert.ok(!Buffer.from(builtStatic.protoBytes).toString('hex').includes('6801'))

	// An animated sticker stamps the flag and the VP8X canvas.
	const animWebp = animatedWebp(20, 24)
	assert.equal(webpIsAnimated(animWebp), true)
	const builtAnim = await buildSoundSticker(upload, animWebp, oggStream())
	assert.equal(builtAnim.sticker.isAnimated, true)
	assert.equal(builtAnim.sticker.width, 20)
	assert.equal(builtAnim.sticker.height, 24)
	assert.equal(builtAnim.content.stickerAudio.sticker.isAnimated, true)
	const parsedAnim = parseMessageProto(builtAnim.protoBytes).content.stickerAudio.sticker
	assert.equal(parsedAnim.width, 20)
	assert.equal(parsedAnim.height, 24)
	assert.equal(parsedAnim.isAnimated, true)
	assert.ok(Buffer.from(builtAnim.protoBytes).toString('hex').includes('6801'))

	// Control: the plain sticker surface stamps the same facts.
	const plain = await buildSticker(upload, staticWebp)
	assert.equal(plain.sticker.isAnimated, undefined)
	assert.equal(plain.sticker.width, 10)
	assert.equal(plain.sticker.height, 12)
})

// ---- HB-1004 addendum 167: sound sticker upload copies -------------------------

test('HB-1004 addendum 167: the sound sticker upload port receives copies (fix320-sound-sticker-upload-copy)', async () => {
	const sticker = vp8lWebp()
	// HB-1041 addendum 2 fixture amendment: the audio is
	// a complete Ogg/Opus stream; the copy assertions
	// below judge against these bytes.
	const audio = oggStream()
	const pristineAudio = new Uint8Array(audio)
	let capturedAudio
	let capturedStickerSnapshot
	const mutatingUpload = async (bytes, type) => {
		// Batch 3.0.25 amendment (item 76): per-type enc hash.
		const answer = descriptor(bytes, {}, type)
		if (type === 'audio') {
			bytes[0] = 99
			capturedAudio = new Uint8Array(bytes)
		}

		if (type === 'sticker') {
			capturedStickerSnapshot = new Uint8Array(bytes)
			bytes[0] = 99
		}

		// Detach the received buffer, as a port handing the
		// bytes to a worker would: on the library's live
		// buffer this zeroed the lengths the build stamps
		// after the upload await.
		structuredClone(bytes.buffer, { transfer: [bytes.buffer] })
		return answer
	}

	const built = await buildSoundSticker(mutatingUpload, sticker, audio)
	// The port mutated and detached its own copies: the audio
	// it received carries the mutation, yet the stamped hash
	// still names the audio this build hashed, the lengths
	// stamped after the await still describe the real media,
	// and the caller's buffers are untouched.
	assert.equal(capturedAudio[0], 99)
	assert.equal(computeSoundSha256(pristineAudio), built.soundSha256)
	assert.equal(computeSoundSha256(audio), built.soundSha256)
	assert.deepEqual(audio, pristineAudio)
	assert.equal(built.audio.fileLength, pristineAudio.length)
	assert.equal(built.sticker.fileLength, stampSoundSha256IntoWebP(sticker, built.soundSha256).length)
	// The sticker copy the port received was the stamped
	// sticker, hash link intact, before the port mutated it.
	assert.deepEqual(capturedStickerSnapshot, stampSoundSha256IntoWebP(sticker, built.soundSha256))
	assert.equal(readSoundSha256FromWebP(capturedStickerSnapshot), built.soundSha256)

	// Control: a non-mutating port sees the same bytes.
	let seenAudio
	const honestUpload = async (bytes, type) => {
		if (type === 'audio') {
			seenAudio = new Uint8Array(bytes)
		}

		// Batch 3.0.25 amendment (item 76): per-type enc hash.
		return descriptor(bytes, {}, type)
	}
	const honest = await buildSoundSticker(honestUpload, vp8lWebp(), oggStream())
	assert.equal(computeSoundSha256(seenAudio), honest.soundSha256)
})

// ---- HB-858 addendum 3: ghost send targets -------------------------------------

test('HB-858 addendum 3: sendSticker/sendSoundSticker bind the target chat domain before upload (fix320-sticker-send-jid-domain-binding)', async () => {
	let uploads = 0
	let sends = 0
	const upload = async (bytes) => {
		uploads += 1
		return descriptor(bytes)
	}
	const sender = {
		send: async () => {
			sends += 1
		}
	}

	for (const ghost of ['abc', 'abc@s.whatsapp.net', '999@evil.example', '@newsletter']) {
		uploads = 0
		sends = 0
		await assert.rejects(() => sendSticker(sender, ghost, vp8lWebp(), upload), isInvalidRequest, `ghost ${ghost} must be refused`)
		assert.equal(uploads, 0)
		assert.equal(sends, 0)
	}

	uploads = 0
	sends = 0
	await assert.rejects(() => sendSoundSticker(sender, 'abc', vp8lWebp(), new Uint8Array([1]), upload), isInvalidRequest)
	assert.equal(uploads, 0)
	assert.equal(sends, 0)

	// Controls: every recorded chat domain sends.
	for (const jid of [USER_JID, '123456789-987654321@g.us', '120363025123456@newsletter', 'status@broadcast']) {
		uploads = 0
		sends = 0
		await sendSticker(sender, jid, vp8lWebp(), upload)
		assert.equal(uploads, 1, `target ${jid} must upload`)
		assert.equal(sends, 1, `target ${jid} must send`)
	}
})
