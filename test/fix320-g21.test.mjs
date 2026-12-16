// fix320-g21.test.mjs — batch 3.0.20 cluster G21 (run-2726, focus 5 media)
// regression tests: HB-1004 add. 152, HB-982 add. 74, HB-975 add. 49,
// HB-1037 add. 1, HB-1018 add. 80, HB-676 add. 78.
// Fully offline against fake ports and crafted WebP bytes. Cases mirror
// the run-2726 hunt probe (p2726-focus5 T/X cases + C controls), whose
// archived logs carry the pre-fix BUG verdicts.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { groupStatusOf, mediaSpoilerOf, withGroupStatus, withMediaSpoiler } from '../dist/esm/services/content.js'
import { MediaService } from '../dist/esm/services/media.js'
import { assertSendableMedia } from '../dist/esm/services/messages.js'
import { buildSoundSticker, sendSoundSticker } from '../dist/esm/services/sound-sticker.js'
import { buildMusicAllowlist, buildLinkSticker, isMusicHostAllowed, parseMusicUrlHost } from '../dist/esm/services/status-stickers.js'
import { buildSticker, sendSticker } from '../dist/esm/services/sticker.js'
import {
	buildStickerExifPayload,
	readStickerExifFromWebP,
	readWebpChunks,
	webpCanvasSize,
	webpIsAnimated,
	writeWebpExif
} from '../dist/esm/services/sticker-exif.js'
import { RecentMessageStore, ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'

let unhandled = 0
process.on('unhandledRejection', () => {
	unhandled += 1
})
const tick = () => new Promise((resolve) => setTimeout(resolve, 15))

const codeOf = (error) => (error && typeof error === 'object' && 'code' in error ? String(error.code) : 'NONE')
const settle = async (fn) => {
	try {
		return { ok: true, value: await fn() }
	} catch (error) {
		return { ok: false, error, code: codeOf(error) }
	}
}
const expectCode = async (fn, code) => {
	const r = await settle(fn)
	assert.equal(r.ok, false, `expected ${code}, got success`)
	assert.equal(r.code, code)
	return r
}

// ---- WebP crafting helpers (mirrors the hunt probe) ----
const u32le = (n) => [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff]
const chunk = (fourCC, data) => {
	const body = [...fourCC].map((c) => c.charCodeAt(0)).concat(u32le(data.length), [...data])
	if (data.length % 2) body.push(0)
	return body
}
const webp = (...chunks) => {
	const body = chunks.flat()
	return new Uint8Array([0x52, 0x49, 0x46, 0x46, ...u32le(4 + body.length), 0x57, 0x45, 0x42, 0x50, ...body])
}
const vp8l = (w, h) => {
	const bits = (w - 1) | ((h - 1) << 14)
	// Batch 3.0.25 amendment (item 210): VP8L data carries a
	// byte past the 5-byte header.
	return chunk('VP8L', [0x2f, ...u32le(bits), 0])
}
const vp8x = (w, h, flags = 0) =>
	chunk('VP8X', [flags, 0, 0, 0, (w - 1) & 0xff, ((w - 1) >> 8) & 0xff, ((w - 1) >> 16) & 0xff, (h - 1) & 0xff, ((h - 1) >> 8) & 0xff, ((h - 1) >> 16) & 0xff])
const plainWebp = webp(vp8l(100, 100))
const hash32 = new Uint8Array(32).fill(7)
// HB-957 addendum 2 fixture amendment: the descriptor hash
// is the SHA-256 of the bytes handed to the port.
// HB-1018 addendum 86 fixture amendment: the descriptor
// carries a media key, the downloadable shape the encoder
// now requires.
const goodDescriptor = (bytes) => ({ url: 'https://mmg.whatsapp.net/v/t62.7118-24/abc', fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()), mediaKey: new Uint8Array(32).fill(7) })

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
const lyingHash = () => new Proxy(new Uint8Array([7]), { get(t, p) { if (p === 'length') return 32; return Reflect.get(t, p) } })
const exifChunkData = (doc) => {
	const p = new TextEncoder().encode(JSON.stringify(doc))
	const e = new Uint8Array(26 + p.length)
	e[0] = 0x49
	e[1] = 0x49
	e[2] = 0x2a
	e[8] = 1
	e[10] = 0x41
	e[11] = 0x57
	e[12] = 7
	const dv = new DataView(e.buffer)
	dv.setUint32(4, 8, true)
	dv.setUint32(14, p.length, true)
	dv.setUint32(18, 26, true)
	e.set(p, 26)
	return e
}

// ================= HB-1004 addendum 152 =================

test('HB-1004 add. 152: sticker validateUploadedMedia refuses a Proxy hash claiming 32 bytes (T1)', async () => {
	await expectCode(() => buildSticker(async () => ({ url: 'https://mmg.whatsapp.net/v/t62.7118-24/abc', fileSha256: lyingHash() }), plainWebp), 'service/invalid-request')
	await expectCode(() => buildSticker(async () => ({ url: 'https://mmg.whatsapp.net/v/t62.7118-24/abc', fileSha256: new Uint8Array([7]) }), plainWebp), 'service/invalid-request')
	const good = await settle(() => buildSticker(async (bytes) => goodDescriptor(bytes), plainWebp))
	assert.equal(good.ok, true)
})

test('HB-1004 add. 152: sound-sticker descriptor getter and Proxy hash are structured refusals (T2/T2b)', async () => {
	const evilDesc = { fileSha256: new Uint8Array(hash32) }
	Object.defineProperty(evilDesc, 'url', { get() { throw new Error('boom-url') } })
	await expectCode(() => buildSoundSticker(async () => evilDesc, plainWebp, new Uint8Array([1, 2, 3])), 'service/invalid-request')
	await expectCode(() => buildSticker(async () => evilDesc, plainWebp), 'service/invalid-request')
	await expectCode(
		() => buildSoundSticker(async () => ({ url: 'https://mmg.whatsapp.net/v/t62.7118-24/abc', fileSha256: lyingHash() }), plainWebp, new Uint8Array([1, 2, 3])),
		'service/invalid-request'
	)
})

test('HB-1004 add. 152: sound-sticker Proxy audio is refused structurally, plain audio builds (T3)', async () => {
	const proxyAudio = new Proxy(new Uint8Array([1, 2, 3]), { get(t, p) { return Reflect.get(t, p) } })
	await expectCode(() => buildSoundSticker(async (bytes) => goodDescriptor(bytes), plainWebp, proxyAudio), 'service/invalid-request')
	const plain = await settle(() => buildSoundSticker(async (bytes) => goodDescriptor(bytes), plainWebp, oggStream()))
	assert.equal(plain.ok, true)
})

test('HB-1004 add. 152: sendSoundSticker send getter and options getter are structured (T4/T4b)', async () => {
	const evilSender = {}
	Object.defineProperty(evilSender, 'send', { get() { throw new Error('boom-send') } })
	await expectCode(() => sendSoundSticker(evilSender, '628123@s.whatsapp.net', plainWebp, new Uint8Array([1]), async () => goodDescriptor()), 'service/sound-sticker-no-sender')
	await expectCode(() => sendSticker(evilSender, '628123@s.whatsapp.net', plainWebp, async () => goodDescriptor()), 'service/sticker-no-sender')
	const evilOpts = {}
	Object.defineProperty(evilOpts, 'seconds', { get() { throw new Error('boom-seconds') } })
	await expectCode(() => buildSoundSticker(async () => goodDescriptor(), plainWebp, new Uint8Array([1]), evilOpts), 'service/invalid-request')
})

test('HB-1004 add. 152: MediaService constructor port/bus getters are structured (T6)', async () => {
	const proxyPort = new Proxy({}, { get(t, p) { if (p === 'query') throw new Error('boom-query'); return Reflect.get(t, p) } })
	await expectCode(() => new MediaService(proxyPort), 'service/invalid-request')
	await expectCode(() => new MediaService(null), 'service/invalid-request')
	const evilBus = {}
	Object.defineProperty(evilBus, 'emit', { get() { throw new Error('boom-emit') } })
	await expectCode(() => new MediaService({ query: async () => ({}) }, evilBus), 'service/invalid-request')
})

test('HB-1004 add. 152: downloadMedia hostile mediaType toString is structured (T6b)', async () => {
	const svc = new MediaService({ query: async () => ({ tag: 'iq', attrs: {}, content: [] }) }, undefined, {
		fetch: async () => ({ ok: false, status: 404, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0), body: null, headers: { get: () => null } })
	})
	const hostile = { toString() { throw new Error('boom-tostring') } }
	await expectCode(() => svc.downloadMedia({ mediaType: hostile, mediaKey: new Uint8Array(32), url: 'https://mmg.whatsapp.net/x' }), 'service/invalid-request')
	await expectCode(() => svc.downloadMedia({ mediaType: 'bogus', mediaKey: new Uint8Array(32), url: 'https://mmg.whatsapp.net/x' }), 'service/invalid-request')
	await expectCode(() => svc.uploadMedia(new Uint8Array([1]), { mediaType: hostile }), 'service/unsupported')
})

test('HB-1004 add. 152: sticker-exif readers never throw on a Proxy WebP (T9/T9b/T9c)', async () => {
	const stamped = writeWebpExif(plainWebp, buildStickerExifPayload({ packId: 'p1', packName: 'Pack' }))
	const proxyWebp = new Proxy(stamped, { get(t, p) { if (p === '0') throw new Error('boom-idx0'); return Reflect.get(t, p) } })
	assert.equal(readStickerExifFromWebP(proxyWebp), undefined)
	assert.equal(webpIsAnimated(proxyWebp), false)
	assert.equal(webpCanvasSize(proxyWebp), undefined)
	await expectCode(() => readWebpChunks(proxyWebp), 'service/invalid-request')
	assert.equal(readStickerExifFromWebP(stamped)?.packId, 'p1')
})

test('HB-1004 add. 152: view-once content/media getters are structured (T12)', async () => {
	const dl = new ViewOnceDownloader(async () => new Uint8Array([1, 2, 3]))
	const evilContent = {}
	Object.defineProperty(evilContent, 'image', { get() { throw new Error('boom-image') } })
	const r = await settle(() => dl.downloadViewOnce({ id: 'M1', chatId: '6281281@s.whatsapp.net', from: '6281281@s.whatsapp.net', fromMe: false, timestamp: 1, content: evilContent }))
	assert.equal(r.ok, false)
	assert.notEqual(r.code, 'NONE')
	await expectCode(
		() => dl.downloadViewOnce({ id: 'M1', chatId: '6281281@s.whatsapp.net', from: '6281281@s.whatsapp.net', fromMe: false, timestamp: 1, content: { text: 'hi' } }),
		'runtime/view-once-no-media'
	)
	const evilMedia = { url: 'https://mmg.whatsapp.net/v/x', viewOnce: true }
	Object.defineProperty(evilMedia, 'mediaKey', { get() { throw new Error('boom-key') } })
	const r2 = await settle(() =>
		dl.downloadViewOnce({ id: 'M2', chatId: '6281281@s.whatsapp.net', from: '6281281@s.whatsapp.net', fromMe: false, timestamp: 1, viewOnce: 'v2', content: { image: evilMedia } })
	)
	assert.equal(r2.ok, false)
	assert.equal(r2.code, 'runtime/view-once-key-missing')
})

test('HB-1004 add. 152: RecentMessageStore.remember getters are structured (T13/T13b)', async () => {
	const store = new RecentMessageStore()
	const evilMsg = { chatId: '6281281@s.whatsapp.net', content: { text: 'x' } }
	Object.defineProperty(evilMsg, 'id', { get() { throw new Error('boom-id') } })
	await expectCode(() => store.remember(evilMsg), 'runtime/recent-store-invalid-message')
	await expectCode(() => store.remember({ id: '', chatId: '6281281@s.whatsapp.net', content: { text: 'x' } }), 'runtime/recent-store-invalid-message')
	const proxyContent = new Proxy({ text: 'x' }, { ownKeys() { throw new Error('boom-ownkeys') } })
	await expectCode(() => store.remember({ id: 'M9', chatId: '6281281@s.whatsapp.net', content: proxyContent }), 'runtime/recent-store-invalid-message')
})

test('HB-1004 add. 152: send gate refuses a length-lying mediaKey and a throwing key getter (T15/T15b)', async () => {
	const content = { image: { url: 'https://mmg.whatsapp.net/v/x', mediaKey: lyingHash(), fileSha256: new Uint8Array(32).fill(1), fileEncSha256: new Uint8Array(32).fill(2) } }
	await expectCode(() => assertSendableMedia(content), 'messages/invalid-input')
	const shortKey = { image: { url: 'https://mmg.whatsapp.net/v/x', mediaKey: new Uint8Array([9]), fileSha256: new Uint8Array(32).fill(1), fileEncSha256: new Uint8Array(32).fill(2) } }
	await expectCode(() => assertSendableMedia(shortKey), 'messages/invalid-input')
	const evilSlot = { url: 'https://mmg.whatsapp.net/v/x' }
	Object.defineProperty(evilSlot, 'mediaKey', { get() { throw new Error('boom-key') } })
	await expectCode(() => assertSendableMedia({ image: evilSlot }), 'messages/invalid-input')
	const good = await settle(() => assertSendableMedia({ image: { url: 'https://mmg.whatsapp.net/v/x', mediaKey: new Uint8Array(32) } }))
	assert.equal(good.ok, true)
	const plaintext = await settle(() =>
		assertSendableMedia({ image: { url: 'https://mmg.whatsapp.net/v/x', fileSha256: new Uint8Array(32).fill(3), fileEncSha256: new Uint8Array(32).fill(3) } })
	)
	assert.equal(plaintext.ok, true)
})

test('HB-1004 add. 152: mediaSpoilerOf/groupStatusOf getters answer false, writers refuse structurally (X1)', async () => {
	const evilInner = {}
	Object.defineProperty(evilInner, 'spoiler', { get() { throw new Error('boom-spoiler') } })
	assert.equal(mediaSpoilerOf({ image: evilInner }), false)
	assert.equal(mediaSpoilerOf({ image: { spoiler: true } }), true)
	assert.equal(mediaSpoilerOf({ image: null }), false)
	const evilGroup = {}
	Object.defineProperty(evilGroup, 'groupStatus', { get() { throw new Error('boom-group') } })
	assert.equal(groupStatusOf({ image: evilGroup }), false)
	const evilContent = {}
	Object.defineProperty(evilContent, 'image', { enumerable: true, get() { throw new Error('boom-image') } })
	await expectCode(() => withMediaSpoiler(evilContent), 'content/invalid-content')
	await expectCode(() => withGroupStatus(evilContent), 'content/invalid-group-status')
	assert.equal(withMediaSpoiler({ image: { url: 'https://mmg.whatsapp.net/v/x' } }).image.spoiler, true)
})

// ================= HB-982 addendum 74 =================

test('HB-982 add. 74: allowedUploadHosts walk is budgeted and dedupe-counted (T5/T5b)', async () => {
	const lyingHosts = new Proxy(['mmg.whatsapp.net'], {
		get(t, p) {
			if (p === 'length') return 1
			if (p === Symbol.iterator) return function* () { for (let i = 0; i < 200; i++) yield `h${i}.example.test` }
			return Reflect.get(t, p)
		}
	})
	const upload = async (bytes) => ({ url: 'https://h150.example.test/v/t62.7118-24/abc', fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()), mediaKey: new Uint8Array(32).fill(7) })
	await expectCode(() => buildSticker(upload, plainWebp, undefined, { allowedUploadHosts: lyingHosts }), 'service/invalid-request')
	await expectCode(() => buildSoundSticker(upload, plainWebp, new Uint8Array([1]), undefined, { allowedUploadHosts: lyingHosts }), 'service/invalid-request')
	const plain65 = Array.from({ length: 65 }, (_, i) => `h${i}.example.test`)
	await expectCode(() => buildSticker(upload, plainWebp, undefined, { allowedUploadHosts: plain65 }), 'service/invalid-request')
	const dup65 = Array.from({ length: 65 }, () => 'h150.example.test')
	const dup = await settle(() => buildSticker(upload, plainWebp, undefined, { allowedUploadHosts: dup65 }))
	assert.equal(dup.ok, true)
	const single = await settle(() => buildSticker(upload, plainWebp, undefined, { allowedUploadHosts: ['h150.example.test'] }))
	assert.equal(single.ok, true)
})

test('HB-982 add. 74: resolveDownloadUrl caps the url locator at 8192 before any fetch (T7)', async () => {
	let fetchedUrl = ''
	const svc = new MediaService({ query: async () => ({ tag: 'iq', attrs: {}, content: [] }) }, undefined, {
		fetch: async (url) => { fetchedUrl = url; return { ok: false, status: 404, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0), body: null, headers: { get: () => null } } }
	})
	const hugeUrl = 'https://mmg.whatsapp.net/' + 'a'.repeat(100000)
	await expectCode(() => svc.downloadMedia({ mediaType: 'image', mediaKey: new Uint8Array(32), url: hugeUrl }), 'service/invalid-request')
	assert.equal(fetchedUrl, '')
	await expectCode(() => svc.downloadMedia({ mediaType: 'image', mediaKey: new Uint8Array(32), directPath: '/' + 'a'.repeat(9000) }), 'service/invalid-request')
})

// Batch 3.0.25 amendment (item 114): peer-crafted EXIF files
// are assembled with typed-array writes (the array-spread
// chunk helper cannot carry the ~100 MB T11b document).
const peerExifWebp = (doc) => {
	const exif = exifChunkData(doc)
	const head = webp(vp8x(100, 100, 0x08))
	const tail = new Uint8Array(vp8l(100, 100))
	const exifChunk = new Uint8Array(8 + exif.length + (exif.length % 2))
	exifChunk.set([0x45, 0x58, 0x49, 0x46], 0)
	new DataView(exifChunk.buffer).setUint32(4, exif.length, true)
	exifChunk.set(exif, 8)
	const out = new Uint8Array(head.length + exifChunk.length + tail.length)
	out.set(head, 0)
	out.set(exifChunk, head.length)
	out.set(tail, head.length + exifChunk.length)
	new DataView(out.buffer).setUint32(4, out.length - 8, true)
	return out
}

test('HB-982 add. 74: EXIF pack fields are length-capped at writer and reader (T11)', async () => {
	await expectCode(() => buildStickerExifPayload({ packName: 'x'.repeat(100000) }), 'service/invalid-request')
	await expectCode(() => buildStickerExifPayload({ packId: 'x'.repeat(2000) }), 'service/invalid-request')
	const ok = await settle(() => buildStickerExifPayload({ packName: 'x'.repeat(1024) }))
	assert.equal(ok.ok, true)
	// Batch 3.0.25 amendment (item 114): the writer now refuses
	// oversize EXIF itself, so the peer-crafted file the reader
	// trials judge is assembled by hand.
	const peer = peerExifWebp({ 'sticker-pack-name': 'x'.repeat(2000), 'sticker-pack-id': 'p1' })
	const read = readStickerExifFromWebP(peer)
	assert.equal(read?.packName, undefined)
	assert.equal(read?.packId, 'p1')
	const oversizeDoc = peerExifWebp({ 'sticker-pack-name': 'x'.repeat(100000), 'sticker-pack-id': 'p1' })
	assert.equal(readStickerExifFromWebP(oversizeDoc), undefined)
})

test('HB-982 add. 74: reader emojis walk is budgeted and stops at 64 unique (T11b)', async () => {
	const bigEmoji = 'a'.repeat(50000)
	const doc = { emojis: Array.from({ length: 2000 }, (_, i) => bigEmoji + i) }
	// Batch 3.0.25 amendment (item 114): hand-assembled peer file.
	const exifBytes = peerExifWebp(doc)
	const t0 = Date.now()
	const read = readStickerExifFromWebP(exifBytes)
	const elapsed = Date.now() - t0
	// Pre-fix this read took 18-22 s (filter+Set+control scan
	// over all 2000 entries, after parsing the ~100 MB peer
	// document). The document cap refuses it before parse.
	assert.ok(elapsed < 300, `emojis walk took ${elapsed}ms`)
	assert.equal(read, undefined)
	const many = { emojis: Array.from({ length: 200 }, (_, i) => `e${i}`) }
	const manyRead = readStickerExifFromWebP(peerExifWebp(many))
	assert.equal(manyRead?.emojis?.length, 64)
	const small = readStickerExifFromWebP(writeWebpExif(plainWebp, buildStickerExifPayload({ emojis: ['😀', '🔥'] })))
	assert.equal(small?.emojis?.length, 2)
})

test('HB-982 add. 74: music allowlist host and url caps (T14/T14b/T14c)', async () => {
	const longHost = 'a'.repeat(300) + '.example.test'
	await expectCode(() => buildMusicAllowlist([longHost]), 'content/music-invalid-allowlist')
	const hugeUrl = 'https://example.test/' + 'a'.repeat(100000)
	await expectCode(() => parseMusicUrlHost(hugeUrl), 'content/music-invalid-url')
	assert.equal(isMusicHostAllowed(hugeUrl, ['example.test']), false)
	assert.equal(parseMusicUrlHost('https://example.test/track'), 'example.test')
	await expectCode(() => buildLinkSticker({ stickerRef: 's1', url: hugeUrl }), 'content/sticker-invalid-input')
})

// ================= HB-975 addendum 49 =================

test('HB-975 add. 49: RecentMessageStore capacity and ttlMs carry ceilings (T13c)', async () => {
	await expectCode(() => new RecentMessageStore({ capacity: 1e12 }), 'runtime/recent-store-invalid-options')
	await expectCode(() => new RecentMessageStore({ capacity: 100001 }), 'runtime/recent-store-invalid-options')
	await expectCode(() => new RecentMessageStore({ capacity: 0 }), 'runtime/recent-store-invalid-options')
	await expectCode(() => new RecentMessageStore({ ttlMs: 400 * 24 * 60 * 60 * 1000 }), 'runtime/recent-store-invalid-options')
	const atCeiling = await settle(() => new RecentMessageStore({ capacity: 100000, ttlMs: 366 * 24 * 60 * 60 * 1000 }))
	assert.equal(atCeiling.ok, true)
	const defaults = await settle(() => new RecentMessageStore())
	assert.equal(defaults.ok, true)
})

// ================= HB-1037 addendum 1 =================

test('HB-1037 add. 1: webpCanvasSize refuses a duplicate VP8X behind an animated claim (T10)', async () => {
	assert.equal(webpCanvasSize(webp(vp8x(100, 100, 0x02), vp8x(50, 50, 0), vp8l(100, 100))), undefined)
	assert.equal(webpCanvasSize(webp(vp8x(100, 100, 0), vp8x(50, 50, 0), vp8l(100, 100))), undefined)
	assert.equal(webpCanvasSize(webp(vp8x(100, 100, 0), chunk('ANIM', [0, 0, 0, 0, 0, 0]), vp8x(50, 50, 0), vp8l(100, 100))), undefined)
	// HB-1037 addendum 3 fixture amendment: the animated
	// controls carry the coherent frame evidence the
	// container analysis now binds (ANIM plus an ANMF
	// frame), and an imageless VP8X carries no canvas.
	const anmf = (w, h) => chunk('ANMF', [0, 0, 0, 0, 0, 0, (w - 1) & 0xff, ((w - 1) >> 8) & 0xff, ((w - 1) >> 16) & 0xff, (h - 1) & 0xff, ((h - 1) >> 8) & 0xff, ((h - 1) >> 16) & 0xff, 0, 0, 0, 0, ...vp8l(w, h)])
	assert.equal(webpCanvasSize(webp(vp8x(100, 100, 0x02), chunk('ANIM', [0, 0, 0, 0, 0, 0]), anmf(100, 100)))?.width, 100)
	assert.equal(webpCanvasSize(webp(vp8x(100, 100, 0x02), chunk('ANIM', [0, 0, 0, 0, 0, 0]), anmf(50, 50)))?.width, 100)
	assert.equal(webpCanvasSize(webp(vp8x(100, 100, 0x02))), undefined)
	assert.equal(webpCanvasSize(plainWebp)?.width, 100)
})

// ================= HB-1018 addendum 80 =================

test('HB-1018 add. 80: view-once caption with C0/ESC controls is omitted, download stands (T12b)', async () => {
	const dl = new ViewOnceDownloader(async () => new Uint8Array([1, 2, 3]))
	const base = { chatId: '6281281@s.whatsapp.net', from: '6281281@s.whatsapp.net', fromMe: false, timestamp: 1, viewOnce: 'v2' }
	const withCaption = (id, caption) => ({ ...base, id, content: { image: { mediaKey: new Uint8Array(32), url: 'https://mmg.whatsapp.net/v/x', caption, viewOnce: true } } })
	const esc = await settle(() => dl.downloadViewOnce(withCaption('M2', 'hi\u001b[31mRED\u0000there')))
	assert.equal(esc.ok, true)
	assert.equal(esc.value.caption, undefined)
	const lone = await settle(() => dl.downloadViewOnce(withCaption('M3', 'bad\ud800x')))
	assert.equal(lone.ok, true)
	assert.equal(lone.value.caption, undefined)
	const cr = await settle(() => dl.downloadViewOnce(withCaption('M4', 'line\rrewrite')))
	assert.equal(cr.ok, true)
	assert.equal(cr.value.caption, undefined)
	const plain = await settle(() => dl.downloadViewOnce(withCaption('M5', 'hello\nworld')))
	assert.equal(plain.ok, true)
	assert.equal(plain.value.caption, 'hello\nworld')
})

// ================= HB-676 addendum 78 =================

test('HB-676 add. 78: readResult getter refusal is immediate — one fetch, no resume burn (T8)', async () => {
	let fetchCalls = 0
	const evilReader = { read: async () => { const o = {}; Object.defineProperty(o, 'done', { get() { throw new Error('boom-done') } }); return o }, cancel: async () => {} }
	const svc = new MediaService({ query: async () => ({ tag: 'iq', attrs: {}, content: [] }) }, undefined, {
		fetch: async () => { fetchCalls += 1; return { ok: true, status: 200, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0), body: { getReader: () => evilReader, cancel: async () => {} }, headers: { get: () => null } } }
	})
	await expectCode(() => svc.downloadMedia({ mediaType: 'image', mediaKey: new Uint8Array(32), url: 'https://mmg.whatsapp.net/x' }), 'service/download-failed')
	assert.equal(fetchCalls, 1)
})

test('HB-676 add. 78: readResult value getter refusal is immediate too', async () => {
	let fetchCalls = 0
	const evilReader = { read: async () => { const o = { done: false }; Object.defineProperty(o, 'value', { get() { throw new Error('boom-value') } }); return o }, cancel: async () => {} }
	const svc = new MediaService({ query: async () => ({ tag: 'iq', attrs: {}, content: [] }) }, undefined, {
		fetch: async () => { fetchCalls += 1; return { ok: true, status: 200, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0), body: { getReader: () => evilReader, cancel: async () => {} }, headers: { get: () => null } } }
	})
	await expectCode(() => svc.downloadMedia({ mediaType: 'image', mediaKey: new Uint8Array(32), url: 'https://mmg.whatsapp.net/x' }), 'service/download-failed')
	assert.equal(fetchCalls, 1)
})

test('HB-676 add. 78 control: a genuine mid-stream rejection still resumes to the attempt budget', async () => {
	let fetchCalls = 0
	const failingReader = { read: async () => { throw new Error('stream reset') }, cancel: async () => {} }
	const svc = new MediaService({ query: async () => ({ tag: 'iq', attrs: {}, content: [] }) }, undefined, {
		fetch: async () => { fetchCalls += 1; return { ok: true, status: 200, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0), body: { getReader: () => failingReader, cancel: async () => {} }, headers: { get: () => null } } }
	})
	await expectCode(() => svc.downloadMedia({ mediaType: 'image', mediaKey: new Uint8Array(32), url: 'https://mmg.whatsapp.net/x' }), 'service/download-failed')
	assert.equal(fetchCalls, 8)
})

test('no unhandled rejections leaked', async () => {
	await tick()
	assert.equal(unhandled, 0)
})
