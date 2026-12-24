// fix322-g5-media.test.mjs — batch 3.0.22 group G5 (media 2).
// Items 55, 56, 93, 96-103. Trials fail without the fixes
// (item 55 is the test-coverage item: it fails against the
// pre-addendum-177 tree and passes on the landed fix).

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { withGroupStatus, withMediaSpoiler } from '../dist/esm/services/content.js'
import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { GroupsService } from '../dist/esm/services/groups.js'
import { buildSocialPreview } from '../dist/esm/services/link-preview.js'
import { MediaService } from '../dist/esm/services/media.js'
import { inspectMediaDownload } from '../dist/esm/services/media-inspect.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import { buildSoundSticker } from '../dist/esm/services/sound-sticker.js'
import { buildSticker } from '../dist/esm/services/sticker.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const sha = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
const KEY32 = new Uint8Array(32).fill(7)
const ENC32 = new Uint8Array(32).fill(11)
const MEDIA_URL = 'https://mmg.whatsapp.net/v/x1'

// ---- shared media harness ----------------------------------------------------

const mediaConnResult = (hosts = ['mmg.whatsapp.net']) => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'media_conn', attrs: { auth: 'AUTH1', ttl: '3600' }, content: hosts.map((hostname) => ({ tag: 'host', attrs: { hostname } })) }]
})

const mkMedia = (fetchFn, options = {}) => {
	const counters = { queries: 0, fetches: 0 }
	const port = {
		query: async () => {
			counters.queries += 1
			return mediaConnResult()
		}
	}
	const countingFetch = async (url, init) => {
		counters.fetches += 1
		return fetchFn(url, init)
	}
	return { svc: new MediaService(port, undefined, { fetch: countingFetch, timeoutMs: 5000, ...options }), counters }
}

const respOf = (blob, extra = {}) => ({
	ok: true,
	status: 200,
	json: async () => ({}),
	arrayBuffer: async () => blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength),
	body: null,
	headers: { get: (n) => (n === 'content-length' ? String(blob.length) : null) },
	...extra
})

const plainReq = (blob, url = MEDIA_URL) => {
	const h = sha(blob)
	return { url, mediaType: 'image', fileSha256: h, fileEncSha256: h }
}

const uploadOkResp = () => {
	const body = new TextEncoder().encode(JSON.stringify({ direct_path: '/v/x1', url: MEDIA_URL }))
	return respOf(body)
}

// ---- item 55 (HB-1004 addendum 197): shadow-length thumbnail gate -------------

test('item 55: a thumbnail view with a shadowed length of 0 still builds from its true bytes', () => {
	// fix2122: the thumbnail must prove a readable JPEG frame
	// (SOI + SOF0 16x16 + EOI), not bare SOI/EOI markers.
	const jpeg = new Uint8Array([
		0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x10, 0x00, 0x10, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9
	])
	const shadowed = new Uint8Array(jpeg)
	Object.defineProperty(shadowed, 'length', { value: 0 })
	const built = buildSocialPreview({ text: 'see', url: 'https://example.com/page', jpegThumbnail: shadowed })
	assert.deepEqual(built.content.extendedText.jpegThumbnail, jpeg)
	assert.ok(built.protoBytes.length > 0)
})

test('item 55: an intrinsically empty thumbnail claiming length 5 meets the gate verdict itself', () => {
	const emptyClaim = new Uint8Array(0)
	Object.defineProperty(emptyClaim, 'length', { value: 5 })
	assert.throws(
		() => buildSocialPreview({ text: 'see', url: 'https://example.com/page', jpegThumbnail: emptyClaim }),
		hasCode('content/social-preview-invalid-input')
	)
})

// ---- item 56 (HB-1004 addendum 198): marker spread guard ----------------------

test('item 56: a throwing enumerable getter on the inner record meets the structured marker verdict', () => {
	const inner = {}
	Object.defineProperty(inner, 'boom', {
		enumerable: true,
		get() {
			throw new Error('raw-boom')
		}
	})
	assert.throws(() => withMediaSpoiler({ image: inner }), hasCode('content/invalid-content'))
	assert.throws(() => withGroupStatus({ image: inner }), hasCode('content/invalid-group-status'))
})

test('item 56 controls: readable inner records still take both marks', () => {
	const image = { url: MEDIA_URL, mimetype: 'image/jpeg' }
	assert.equal(withMediaSpoiler({ image }).image.spoiler, true)
	assert.equal(withGroupStatus({ image }).image.groupStatus, true)
	assert.equal(image.spoiler, undefined, 'the caller record is not mutated')
})

// ---- item 93 (HB-899 addendum 10): subscribe rollback atomicity ---------------

const groupsPort = () => ({
	onNode: () => () => {},
	sendNode: () => {},
	query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })
})

const flakyBus = () => {
	const active = new Set()
	const bus = {
		failSecond: true,
		on(event, handler) {
			if (event === 'group-participants.update' && bus.failSecond) {
				throw new Error('bus refused the second subscription')
			}

			active.add(event)
			return () => { active.delete(event) } // fix1992: void ack; delete() boolean is a refused primitive ack
		},
		emit() {}
	}
	return { bus, active }
}

test('item 93: a throwing second subscribe rolls the first subscription back in the constructor', () => {
	const { bus, active } = flakyBus()
	assert.throws(() => new GroupsService(groupsPort(), bus), hasCode('service/invalid-request'))
	assert.equal(active.size, 0, 'no listener survives the failed construction')
})

test('item 93: a throwing second subscribe in start() leaves no half-live service', () => {
	const { bus, active } = flakyBus()
	bus.failSecond = false
	const groups = new GroupsService(groupsPort(), bus)
	assert.equal(active.size, 2)
	groups.dispose()
	assert.equal(active.size, 0)

	bus.failSecond = true
	assert.throws(() => groups.start(), hasCode('service/invalid-request'))
	assert.equal(active.size, 0, 'the first subscription of the failed start was rolled back')

	bus.failSecond = false
	groups.start()
	assert.equal(active.size, 2, 'the retried start installs exactly the pair, no leaked duplicate')
	groups.dispose()
	assert.equal(active.size, 0)
})

// ---- item 96 (HB-676 addendum 100): arrayBuffer() sync throw ------------------

test('item 96: a synchronously throwing arrayBuffer() refuses at once, one fetch only', async () => {
	const blob = new Uint8Array([1, 2, 3, 4, 5])
	const { svc, counters } = mkMedia(async () => respOf(blob, {
		arrayBuffer: () => {
			throw new Error('sync-boom')
		}
	}))
	await assert.rejects(() => svc.downloadMedia(plainReq(blob)), hasCode('service/invalid-response'))
	assert.equal(counters.fetches, 1, 'the resume budget is not burned on a malformed response')
})

test('item 96: the same sync throw on an upload response is terminal, not a per-host failure', async () => {
	const { svc, counters } = mkMedia(async () => respOf(new Uint8Array([1]), {
		arrayBuffer: () => {
			throw new Error('sync-boom')
		}
	}))
	await assert.rejects(
		() => svc.uploadMedia(new Uint8Array([9, 8, 7]), { mediaType: 'image', mediaKey: KEY32 }),
		hasCode('service/invalid-response')
	)
	assert.equal(counters.fetches, 1)
})

test('item 96 control: an asynchronously rejecting arrayBuffer() keeps the resume discipline', async () => {
	const blob = new Uint8Array([1, 2, 3, 4, 5])
	const { svc, counters } = mkMedia(async () => respOf(blob, {
		arrayBuffer: async () => {
			throw new Error('async-reset')
		}
	}))
	await assert.rejects(() => svc.downloadMedia(plainReq(blob)), hasCode('service/download-failed'))
	assert.ok(counters.fetches > 1, 'async failures still resume instead of refusing at once')
})

// ---- item 97 (HB-974 addendum 36): media clock domain -------------------------

test('item 97: an out-of-domain clock reading stamps the wall clock, not 1e21', async () => {
	let nowValue = 1e21
	const { svc, counters } = mkMedia(async () => uploadOkResp(), { now: () => nowValue })
	const info = await svc.refreshMediaConn(false)
	assert.ok(info.fetchedAt < 1e15 && info.fetchedAt > 0, `fetchedAt is a wall-clock stamp, got ${info.fetchedAt}`)

	nowValue = Date.now()
	await svc.refreshMediaConn(false)
	assert.equal(counters.queries, 1, 'the recovered clock still sees the cache as fresh')
})

test('item 97: a fetchedAt ahead of the current reading is stale, not fresh', async () => {
	const base = Date.now()
	let nowValue = base + 3_600_000
	const { svc, counters } = mkMedia(async () => uploadOkResp(), { now: () => nowValue })
	await svc.refreshMediaConn(true)
	assert.equal(counters.queries, 1)

	nowValue = base
	await svc.refreshMediaConn(false)
	assert.equal(counters.queries, 2, 'the stepped-back clock re-queries instead of pinning the cache')
})

// ---- item 98 (HB-982 addendum 109): upload byte cap ---------------------------

test('item 98: an upload past maxUploadBytes refuses media-too-large before any query or fetch', async () => {
	const { svc, counters } = mkMedia(async () => uploadOkResp(), { maxUploadBytes: 1024 })
	await assert.rejects(
		() => svc.uploadMedia(new Uint8Array(2048).fill(3), { mediaType: 'image', mediaKey: KEY32 }),
		hasCode('service/media-too-large')
	)
	assert.equal(counters.fetches, 0)
	assert.equal(counters.queries, 0, 'the cap refuses before the media_conn query and encryption')
})

test('item 98 controls: an in-cap upload lands; an invalid cap option refuses at construction', async () => {
	const { svc, counters } = mkMedia(async () => uploadOkResp(), { maxUploadBytes: 1024 })
	const result = await svc.uploadMedia(new Uint8Array(512).fill(3), { mediaType: 'image', mediaKey: KEY32 })
	assert.equal(result.directPath, '/v/x1')
	assert.equal(counters.fetches, 1)

	assert.throws(() => mkMedia(async () => uploadOkResp(), { maxUploadBytes: 0 }), hasCode('service/invalid-request'))
	assert.throws(() => mkMedia(async () => uploadOkResp(), { maxUploadBytes: 2 * 1024 * 1024 * 1024 }), hasCode('service/invalid-request'))
})

// ---- item 99 (HB-974 addendum 37): sticker descriptor url pathname ------------

const chunk = (fourCC, data) => {
	const out = new Uint8Array(8 + data.length + (data.length % 2))
	out.set([...fourCC].map((c) => c.charCodeAt(0)), 0)
	new DataView(out.buffer).setUint32(4, data.length, true)
	out.set(data, 8)
	return out
}

const webpOf = (chunks) => {
	const body = chunks.reduce((n, c) => n + c.length, 0)
	const out = new Uint8Array(12 + body)
	out.set([0x52, 0x49, 0x46, 0x46], 0)
	new DataView(out.buffer).setUint32(4, 4 + body, true)
	out.set([0x57, 0x45, 0x42, 0x50], 8)
	let at = 12
	for (const c of chunks) {
		out.set(c, at)
		at += c.length
	}

	return out
}

const vp8l = (w, h) => {
	const bits = ((w - 1) | ((h - 1) << 14)) >>> 0
	const data = new Uint8Array(15)
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, bits, true)
	return chunk('VP8L', data)
}

const WEBP = webpOf([vp8l(10, 12)])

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
	view.setUint32(18, seq >>> 0, true)
	page[26] = 1
	page[27] = packet.length
	page.set(packet, 28)
	view.setUint32(22, oggCrc(page), true)
	return page
}

const AUDIO = (() => {
	const head = new Uint8Array(19)
	head.set([...'OpusHead'].map((c) => c.charCodeAt(0)), 0)
	head[8] = 1
	head[9] = 1
	head[10] = 0x38
	head[11] = 0x01
	new DataView(head.buffer).setUint32(12, 48000, true)
	const tags = new Uint8Array(16)
	tags.set([...'OpusTags'].map((c) => c.charCodeAt(0)), 0)
	const pages = [oggPage(0x02, 0, 0, head), oggPage(0x00, 0, 1, tags)]
	for (let i = 0; i < 100; i++) {
		pages.push(oggPage(i === 99 ? 0x04 : 0x00, 312 + 960 * (i + 1), 2 + i, new Uint8Array([8, i & 0xff, 2, 3])))
	}

	return new Uint8Array(pages.flatMap((entry) => [...entry]))
})()

// Batch 3.0.25 amendment (item 76): the enc hash is the
// one this mediaKey produces over the uploaded bytes.
const descriptorUpload = (url) => async (bytes, mediaType) => ({
	url,
	fileSha256: sha(bytes),
	fileEncSha256: computeMediaEncSha256(new Uint8Array(KEY32), mediaType, bytes),
	mediaKey: new Uint8Array(KEY32)
})

test('item 99: a sticker descriptor url with a root or empty-segment pathname refuses at the guard', async () => {
	await assert.rejects(() => buildSticker(descriptorUpload('https://mmg.whatsapp.net/'), WEBP), hasCode('service/invalid-request'))
	await assert.rejects(() => buildSticker(descriptorUpload('https://mmg.whatsapp.net/v//abc'), WEBP), hasCode('service/invalid-request'))
})

test('item 99: a sound-sticker descriptor url with a root pathname refuses at the guard', async () => {
	await assert.rejects(
		() => buildSoundSticker(descriptorUpload('https://mmg.whatsapp.net/'), WEBP, AUDIO),
		hasCode('service/invalid-request')
	)
})

test('item 99 control: a descriptor url naming a real path still builds', async () => {
	const built = await buildSticker(descriptorUpload('https://mmg.whatsapp.net/m/abc'), WEBP)
	assert.ok(built.protoBytes.length > 0)
})

// ---- items 100 + 101 (HB-1018 addendum 93, HB-974 addendum 38) ----------------

const imageInput = (extra = {}) => ({
	url: MEDIA_URL,
	mimetype: 'image/jpeg',
	fileSha256: sha(new Uint8Array([1, 2, 3])),
	mediaKey: KEY32,
	...extra
})

const varint = (value) => {
	let rest = BigInt(value)
	const out = []
	do {
		let byte = Number(rest & 0x7fn)
		rest >>= 7n
		if (rest > 0n) {
			byte |= 0x80
		}

		out.push(byte)
	} while (rest > 0n)
	return new Uint8Array(out)
}

const lenField = (field, bytes) => new Uint8Array([...varint(field * 8 + 2), ...varint(bytes.length), ...bytes])
const numField = (field, value) => new Uint8Array([...varint(field * 8), ...varint(value)])
const joinBytes = (parts) => new Uint8Array(parts.flatMap((part) => [...part]))

/** A hand-built imageMessage proto, for wire values the encoder now refuses. */
const imageProto = ({ caption, fileLength, mediaKeyTimestamp } = {}) => {
	const inner = [
		lenField(1, new TextEncoder().encode(MEDIA_URL)),
		lenField(2, new TextEncoder().encode('image/jpeg')),
		lenField(4, sha(new Uint8Array([1, 2, 3]))),
		lenField(8, KEY32)
	]
	if (caption !== undefined) {
		inner.push(lenField(3, new TextEncoder().encode(caption)))
	}

	if (fileLength !== undefined) {
		inner.push(numField(5, fileLength))
	}

	if (mediaKeyTimestamp !== undefined) {
		inner.push(numField(12, mediaKeyTimestamp))
	}

	return lenField(3, joinBytes(inner))
}

test('item 100: a control, bidi or over-cap caption refuses at the encoder', () => {
	assert.throws(() => buildMessageProto({ image: imageInput({ caption: 'a\u001b[31mred' }) }), hasCode('content/invalid-string'))
	assert.throws(() => buildMessageProto({ image: imageInput({ caption: 'spoof\u202eexe' }) }), hasCode('content/invalid-string'))
	assert.throws(() => buildMessageProto({ image: imageInput({ caption: 'x'.repeat(65_537) }) }), hasCode('content/invalid-string'))
	assert.throws(() => buildMessageProto({ image: imageInput({ caption: 'line\rrewrite' }) }), hasCode('content/invalid-string'))
})

test('item 100: document title and sticker emojis take the same display-text domain', () => {
	assert.throws(
		() => buildMessageProto({
			document: { url: MEDIA_URL, mimetype: 'application/pdf', fileSha256: sha(new Uint8Array([1])), mediaKey: KEY32, fileName: 'a.pdf', title: 'bad\u2066title' }
		}),
		hasCode('content/invalid-string')
	)
	assert.throws(
		() => buildMessageProto({
			sticker: { url: MEDIA_URL, mimetype: 'image/webp', fileSha256: sha(new Uint8Array([1])), mediaKey: KEY32, emojis: 'x'.repeat(65_537) }
		}),
		hasCode('content/invalid-string')
	)
})

test('item 100: an out-of-domain wire caption reads as absent and the media still relays', () => {
	const parsed = parseMessageProto(imageProto({ caption: 'a\u001bbcd' }))
	assert.equal(parsed.content.image.caption, undefined)
	assert.equal(parsed.content.image.url, MEDIA_URL)
	assert.ok(buildMessageProto(parsed.content).length > 0, 'the relay re-encodes without the dropped caption')

	const overCap = parseMessageProto(imageProto({ caption: 'x'.repeat(65_537) }))
	assert.equal(overCap.content.image.caption, undefined)
})

test('item 100 controls: ordinary caption whitespace and in-domain text round-trip', () => {
	const built = buildMessageProto({ image: imageInput({ caption: 'first\nsecond\tthird' }) })
	assert.equal(parseMessageProto(built).content.image.caption, 'first\nsecond\tthird')
	const sticker = buildMessageProto({
		sticker: { url: MEDIA_URL, mimetype: 'image/webp', fileSha256: sha(new Uint8Array([1])), mediaKey: KEY32, emojis: '😀' }
	})
	assert.equal(parseMessageProto(sticker).content.sticker.emojis, '😀')
})

test('item 101: fileLength and mediaKeyTimestamp outside their domains refuse at the encoder', () => {
	assert.throws(() => buildMessageProto({ image: imageInput({ fileLength: 2 ** 40 }) }), hasCode('content/invalid-number'))
	assert.throws(() => buildMessageProto({ image: imageInput({ fileLength: 0 }) }), hasCode('content/invalid-number'))
	assert.throws(() => buildMessageProto({ image: imageInput({ mediaKeyTimestamp: 2 ** 50 }) }), hasCode('content/invalid-number'))
})

test('item 101: out-of-domain wire values read as absent and the media still relays', () => {
	const parsed = parseMessageProto(imageProto({ fileLength: 2 ** 40, mediaKeyTimestamp: 2 ** 50 }))
	assert.equal(parsed.content.image.fileLength, undefined)
	assert.equal(parsed.content.image.mediaKeyTimestamp, undefined)
	assert.equal(parsed.content.image.url, MEDIA_URL)
	assert.ok(buildMessageProto(parsed.content).length > 0)
})

test('item 101 controls: in-domain values round-trip', () => {
	const built = buildMessageProto({ image: imageInput({ fileLength: 1234, mediaKeyTimestamp: 1_700_000_000 }) })
	const parsed = parseMessageProto(built)
	assert.equal(parsed.content.image.fileLength, 1234)
	assert.equal(parsed.content.image.mediaKeyTimestamp, 1_700_000_000)
	const edge = parseMessageProto(imageProto({ fileLength: 1024 * 1024 * 1024, mediaKeyTimestamp: 4_102_444_800 }))
	assert.equal(edge.content.image.fileLength, 1024 * 1024 * 1024)
	assert.equal(edge.content.image.mediaKeyTimestamp, 4_102_444_800)
})

// ---- item 102 (HB-1004 addendum 205): plaintext fallback buffer copy -----------

test('item 102: mutating a plaintext fallback download does not poison the next download', async () => {
	const blob = new Uint8Array([10, 20, 30, 40, 50, 60])
	const shared = blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength)
	const { svc } = mkMedia(async () => respOf(blob, { arrayBuffer: async () => shared }))
	const first = await svc.downloadMedia(plainReq(blob))
	assert.deepEqual(first, blob)
	first[0] ^= 0xff
	const second = await svc.downloadMedia(plainReq(blob))
	assert.deepEqual(second, blob, 'the second download judges the server bytes, not the mutated alias')
})

// ---- item 103 (HB-984 addendum 6): stub wrapper descent ------------------------

test('item 103: a stub on the wrapper node no longer shadows complete media below it', () => {
	const result = inspectMediaDownload({
		messageStubParameters: ['view once unavailable'],
		ephemeralMessage: { message: { imageMessage: { mediaKey: KEY32, url: MEDIA_URL, fileSha256: new Uint8Array(32).fill(5) } } }
	})
	assert.equal(result.status, 'ready')
	assert.equal(result.mediaType, 'image')
	assert.equal(result.media.url, MEDIA_URL)
})

test('item 103 controls: the stub stands when nothing complete is reachable', () => {
	const stubOnly = inspectMediaDownload({ messageStubParameters: ['view once unavailable'] })
	assert.equal(stubOnly.status, 'unavailable')
	assert.equal(stubOnly.reason, 'view-once-unavailable')

	const stubIncomplete = inspectMediaDownload({
		messageStubParameters: ['view once unavailable'],
		ephemeralMessage: { message: { imageMessage: { mediaKey: KEY32 } } }
	})
	assert.equal(stubIncomplete.status, 'unavailable')
	assert.equal(stubIncomplete.reason, 'view-once-unavailable')

	const sameNode = inspectMediaDownload({
		messageStubParameters: ['view once unavailable'],
		imageMessage: { mediaKey: KEY32, url: MEDIA_URL, fileSha256: new Uint8Array(32).fill(5) }
	})
	assert.equal(sameNode.status, 'ready')
})
