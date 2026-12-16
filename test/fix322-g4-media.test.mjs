// fix322-g4-media.test.mjs — batch 3.0.22 group G4 (media).
//
// Item 21 (HB-801 add. 7): repacketize minted a code-3 packet
//   with a zero-byte frame from a TOC-only code-0 packet.
// Item 22 (HB-1037 add. 4): WebP container coherence residue —
//   doubled EXIF inspected ok; ICC/XMP flags unjudged.
// Item 23 (HB-984 add. 5): a stub verdict shadowed complete
//   media on the same node.
// Item 24 (HB-687 add. 2): the inspector missed the content
//   shape spoiler mark (`spoiler: true` on the media record).
// Item 25 (HB-909 add. 3): an entry remember() failure killed
//   a healthy direct view-once download.
// Item 27 (HB-1018 add. 90): peer document fileName traversal
//   surfaced verbatim at parse; relay refused it.
// Item 28 (HB-982 add. 106): directPath-only / mimetype-less
//   parsed media downloaded but could not relay.
// Item 30 (HB-1004 add. 195): shadow-length WebP views were
//   refused by the sticker probe.
// Item 52 (HB-974 add. 34): absent location coordinates
//   fabricated 0,0 at parse.
// Item 53 (HB-982 add. 107): hash parse domain residue —
//   absent/short fileSha256 and short fileEncSha256 inspected
//   ready and downloaded but could not relay.
// Item 54 (HB-609 add. 73): an out-of-range location spelling
//   shadowed the valid fallback spelling.
// Item 57 (HB-1037 add. 5): simple-format WebP EXIF presence
//   and count were unjudged.
//
// Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { inspectMediaDownload } from '../dist/esm/services/media-inspect.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import { repacketizeOggOpusToCode3 } from '../dist/esm/services/ogg-opus.js'
import { inspectStickerWebp } from '../dist/esm/services/sticker.js'
import { buildExifChunkData, readStickerExifFromWebP, webpCanvasSize, writeWebpExif } from '../dist/esm/services/sticker-exif.js'
import { RecentMessageStore, ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

// ---- proto builders -----------------------------------------------------------

const varint = (n) => {
	const out = []
	let value = n
	do {
		let byte = value % 128
		value = Math.floor(value / 128)
		if (value > 0) {
			byte += 128
		}

		out.push(byte)
	} while (value > 0)

	return Buffer.from(out)
}
const fVar = (num, val) => Buffer.concat([varint(num * 8), varint(val)])
const fBytes = (num, bytes) => Buffer.concat([varint(num * 8 + 2), varint(bytes.length), Buffer.from(bytes)])
const fStr = (num, text) => fBytes(num, Buffer.from(text, 'utf8'))
const fFixed64 = (num, value) => {
	const bytes = new Uint8Array(8)
	new DataView(bytes.buffer).setFloat64(0, value, true)
	return Buffer.concat([varint(num * 8 + 1), Buffer.from(bytes)])
}
const cat = (...parts) => Buffer.concat(parts)

const KEY = new Uint8Array(32).fill(9)
const SHA = new Uint8Array(32).fill(7)
const ENC = new Uint8Array(32).fill(11)
const DIRECT = '/v/t62.7118-24/g4-media'
const URL = `https://mmg.whatsapp.net${DIRECT}`

// ---- item 21: HB-801 add. 7 ----------------------------------------------------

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
	const segs = []
	let rem = packet.length
	while (rem >= 255) {
		segs.push(255)
		rem -= 255
	}

	segs.push(rem)
	const page = new Uint8Array(27 + segs.length + packet.length)
	page.set([0x4f, 0x67, 0x67, 0x53], 0)
	page[5] = headerType
	const view = new DataView(page.buffer)
	view.setBigUint64(6, BigInt(granule), true)
	view.setUint32(14, 42, true)
	view.setUint32(18, seq >>> 0, true)
	page[26] = segs.length
	page.set(segs, 27)
	page.set(packet, 27 + segs.length)
	view.setUint32(22, oggCrc(page), true)
	return page
}

const PRESKIP = 312
const opusHead = () => {
	const head = new Uint8Array(19)
	head.set([...'OpusHead'].map((c) => c.charCodeAt(0)), 0)
	head[8] = 1
	head[9] = 1
	head[10] = PRESKIP & 0xff
	head[11] = (PRESKIP >> 8) & 0xff
	new DataView(head.buffer).setUint32(12, 48000, true)
	return head
}
const opusTags = () => {
	const tags = new Uint8Array(16)
	tags.set([...'OpusTags'].map((c) => c.charCodeAt(0)), 0)
	return tags
}
const oggStreamOf = (packets) => {
	const pages = [oggPage(0x02, 0, 0, opusHead()), oggPage(0x00, 0, 1, opusTags())]
	packets.forEach((packet, i) => {
		pages.push(oggPage(i === packets.length - 1 ? 0x04 : 0x00, PRESKIP + 960 * (i + 1), 2 + i, packet))
	})

	const out = new Uint8Array(pages.reduce((n, p) => n + p.length, 0))
	let at = 0
	for (const p of pages) {
		out.set(p, at)
		at += p.length
	}

	return out
}
const toc0 = (config) => (config << 3) & 0xff

test('item 21 (HB-801 add. 7): a TOC-only code-0 packet keeps the stream untouched', () => {
	const tocOnly = new Uint8Array([toc0(1)])
	const stream = oggStreamOf([tocOnly])
	// HB-801 addendum 12: untouched paths return a copy.
	assert.deepEqual(repacketizeOggOpusToCode3(stream), stream, 'the zero-byte frame is never regrouped into code 3')
	assert.notEqual(repacketizeOggOpusToCode3(stream), stream)

	// One empty frame among healthy frames also keeps the whole input.
	const healthy = new Uint8Array([toc0(1), 1, 2, 3])
	const mixed = oggStreamOf([healthy, tocOnly, healthy])
	assert.deepEqual(repacketizeOggOpusToCode3(mixed), mixed)
})

test('item 21 control: healthy code-0 packets still regroup to code 3', () => {
	const healthy = new Uint8Array([toc0(1), 1, 2, 3])
	const stream = oggStreamOf([healthy, healthy, healthy])
	const out = repacketizeOggOpusToCode3(stream)
	assert.notEqual(out, stream)
	// The regrouped audio packet carries code 3 in its TOC low bits.
	assert.ok([...out].some((byte, i) => i > 0 && (byte & 0x03) === 3 && byte === ((1 << 3) | 3)))
})

// ---- items 22 + 57: HB-1037 add. 4 + add. 5 -----------------------------------

const chunkBytes = (fourCC, data) => {
	const out = new Uint8Array(8 + data.length + (data.length % 2))
	out.set([...fourCC].map((c) => c.charCodeAt(0)), 0)
	new DataView(out.buffer).setUint32(4, data.length, true)
	out.set(data, 8)
	return out
}
const riffWrap = (chunks) => {
	let bodyLength = 0
	for (const chunk of chunks) {
		bodyLength += chunk.length
	}

	const out = new Uint8Array(12 + bodyLength)
	out.set([0x52, 0x49, 0x46, 0x46], 0)
	new DataView(out.buffer).setUint32(4, 4 + bodyLength, true)
	out.set([0x57, 0x45, 0x42, 0x50], 8)
	let cursor = 12
	for (const chunk of chunks) {
		out.set(chunk, cursor)
		cursor += chunk.length
	}

	return out
}
const vp8lData = (width, height) => {
	const bits = (width - 1) | ((height - 1) << 14)
	const data = new Uint8Array(6) /* batch 3.0.25 item 210: VP8L data byte past the header */
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, bits, true)
	return data
}
const vp8xData = (width, height, flags) => {
	const data = new Uint8Array(10)
	data[0] = flags
	for (let i = 0; i < 3; i++) {
		data[4 + i] = ((width - 1) >>> (8 * i)) & 0xff
		data[7 + i] = ((height - 1) >>> (8 * i)) & 0xff
	}

	return data
}
const vp8lChunk = (w = 100, h = 50) => chunkBytes('VP8L', vp8lData(w, h))
const exifChunk = () => chunkBytes('EXIF', buildExifChunkData({ 'sticker-pack-name': 'G4' }))
const extendedWebp = (flags, extra = []) => riffWrap([chunkBytes('VP8X', vp8xData(100, 50, flags)), vp8lChunk(), ...extra])

test('item 22 (HB-1037 add. 4): a doubled EXIF chunk carries no canvas verdict', () => {
	const doubled = extendedWebp(0x08, [exifChunk(), exifChunk()])
	assert.equal(webpCanvasSize(doubled), undefined)
	assert.throws(() => inspectStickerWebp(doubled), hasCode('service/invalid-request'))
	assert.equal(readStickerExifFromWebP(doubled), undefined, 'the reader agrees: no single pack document')
})

test('item 22 (HB-1037 add. 4): ICC and XMP flags are judged against their chunks', () => {
	const iccChunk = chunkBytes('ICCP', new Uint8Array([1, 2, 3, 4]))
	const xmpChunk = chunkBytes('XMP ', new TextEncoder().encode('<x/>'))
	assert.equal(webpCanvasSize(extendedWebp(0x20)), undefined, 'ICC flag without an ICCP chunk')
	assert.equal(webpCanvasSize(extendedWebp(0x04)), undefined, 'XMP flag without an XMP chunk')
	assert.equal(webpCanvasSize(extendedWebp(0x00, [iccChunk])), undefined, 'ICCP chunk without the flag')
	assert.equal(webpCanvasSize(extendedWebp(0x00, [xmpChunk])), undefined, 'XMP chunk without the flag')
	assert.equal(webpCanvasSize(extendedWebp(0x20, [iccChunk, iccChunk])), undefined, 'doubled ICCP names no single profile')
	// Controls: flag and chunk in agreement inspect clean.
	assert.deepEqual(webpCanvasSize(extendedWebp(0x20, [iccChunk])), { width: 100, height: 50 })
	assert.deepEqual(webpCanvasSize(extendedWebp(0x04, [xmpChunk])), { width: 100, height: 50 })
	assert.deepEqual(webpCanvasSize(extendedWebp(0x08, [exifChunk()])), { width: 100, height: 50 })
})

test('item 57 (HB-1037 add. 5): simple-format EXIF carries no canvas verdict', () => {
	const doubled = riffWrap([vp8lChunk(), exifChunk(), exifChunk()])
	assert.equal(webpCanvasSize(doubled), undefined, 'doubled simple-format EXIF is not certified')
	assert.throws(() => inspectStickerWebp(doubled), hasCode('service/invalid-request'))
	const single = riffWrap([vp8lChunk(), exifChunk()])
	assert.equal(webpCanvasSize(single), undefined, 'EXIF belongs to the extended format')
	// Control: the plain simple format and the writer-stamped
	// extended form both inspect clean, and the stamped pack reads back.
	assert.deepEqual(webpCanvasSize(riffWrap([vp8lChunk()])), { width: 100, height: 50 })
	const stamped = writeWebpExif(riffWrap([vp8lChunk()]), buildExifChunkData({ 'sticker-pack-name': 'G4' }))
	assert.deepEqual(webpCanvasSize(stamped), { width: 100, height: 50 })
	assert.equal(readStickerExifFromWebP(stamped)?.packName, 'G4')
})

// ---- item 30: HB-1004 add. 195 -------------------------------------------------

test('item 30 (HB-1004 add. 195): shadow-length WebP views probe by their intrinsic bytes', () => {
	const real = riffWrap([vp8lChunk(64, 64)])
	for (const shadow of [5, 999999]) {
		const view = new Uint8Array(real)
		Object.defineProperty(view, 'length', { value: shadow })
		assert.deepEqual(inspectStickerWebp(view), { width: 64, height: 64, isAnimated: false }, `shadow length ${shadow}`)
		assert.deepEqual(webpCanvasSize(view), { width: 64, height: 64 })
	}

	// Control: an intrinsically empty view still refuses.
	const empty = new Uint8Array(0)
	Object.defineProperty(empty, 'length', { value: 999999 })
	assert.throws(() => inspectStickerWebp(empty), hasCode('service/invalid-request'))
})

// ---- items 23 + 24: HB-984 add. 5, HB-687 add. 2 --------------------------------

const completeImage = { mediaKey: KEY, url: URL, directPath: DIRECT, mimetype: 'image/jpeg', fileSha256: SHA, fileEncSha256: ENC }

test('item 23 (HB-984 add. 5): complete media on the stub node outranks the stub verdict', () => {
	const result = inspectMediaDownload({
		imageMessage: completeImage,
		messageStubParameters: ['viewOnceUnavailable']
	})
	assert.equal(result.status, 'ready')
	assert.equal(result.mediaType, 'image')
	assert.deepEqual(result.media.fileSha256, SHA)

	// A complete location on the stub node also outranks it.
	const located = inspectMediaDownload({
		locationMessage: { degreesLatitude: -6.2, degreesLongitude: 106.8 },
		messageStubParameters: ['viewOnceUnavailable']
	})
	assert.equal(located.status, 'ready')
	assert.deepEqual(located.location, { degreesLatitude: -6.2, degreesLongitude: 106.8 })

	// Control: the stub alone still answers unavailable.
	const stubOnly = inspectMediaDownload({ messageStubParameters: ['viewOnceUnavailable'] })
	assert.equal(stubOnly.status, 'unavailable')
	assert.equal(stubOnly.reason, 'view-once-unavailable')
})

test('item 24 (HB-687 add. 2): the content-shape spoiler mark reaches the inspector verdict', () => {
	const result = inspectMediaDownload({ content: { image: { ...completeImage, spoiler: true } } })
	assert.equal(result.status, 'ready')
	assert.equal(result.spoiler, true, 'spoiler: true on the media record is a spoiler mark')

	// Wire-shape record carrying the mark directly.
	const wire = inspectMediaDownload({ imageMessage: { ...completeImage, spoiler: true } })
	assert.equal(wire.spoiler, true)

	// Controls: no mark, and a non-true mark, stay unspoiled;
	// the recorded context flag still counts.
	assert.equal(inspectMediaDownload({ content: { image: completeImage } }).spoiler, false)
	assert.equal(inspectMediaDownload({ content: { image: { ...completeImage, spoiler: 1 } } }).spoiler, false)
	assert.equal(
		inspectMediaDownload({ imageMessage: { ...completeImage, contextInfo: { isSpoiler: true } } }).spoiler,
		true
	)
})

// ---- item 54: HB-609 add. 73 -----------------------------------------------------

test('item 54 (HB-609 add. 73): an out-of-range spelling does not shadow the valid fallback', () => {
	const result = inspectMediaDownload({
		locationMessage: { degreesLatitude: 999, latitude: 10, degreesLongitude: -999, longitude: 20 }
	})
	assert.equal(result.status, 'ready')
	assert.deepEqual(result.location, { degreesLatitude: 10, degreesLongitude: 20 })

	// Addendum 59 control: a corrupt (non-numeric) spelling still falls through.
	const corrupt = inspectMediaDownload({ locationMessage: { degreesLatitude: 'bad', latitude: 10, degreesLongitude: 20 } })
	assert.deepEqual(corrupt.location, { degreesLatitude: 10, degreesLongitude: 20 })

	// Controls: an in-range primary spelling still wins, and a
	// location out of range on every spelling stays unavailable.
	const primary = inspectMediaDownload({
		locationMessage: { degreesLatitude: 5, latitude: 10, degreesLongitude: 6, longitude: 20 }
	})
	assert.deepEqual(primary.location, { degreesLatitude: 5, degreesLongitude: 6 })
	assert.equal(inspectMediaDownload({ locationMessage: { degreesLatitude: 999, degreesLongitude: 20 } }).status, 'unavailable')
})

// ---- item 25: HB-909 add. 3 -------------------------------------------------------

const viewOnceMsg = (media, id = 'm1') => ({
	id,
	chatId: '628111@s.whatsapp.net',
	from: '628111@s.whatsapp.net',
	fromMe: false,
	timestamp: 1700000000,
	viewOnce: 'v2',
	content: { image: media }
})

test('item 25 (HB-909 add. 3): an entry remember failure does not kill the direct download', async () => {
	const calls = []
	const port = async (request) => {
		calls.push(request)
		return new Uint8Array([9, 9, 9])
	}
	// A store whose clock always fails: remember() refuses with
	// the store's structured clock verdict.
	const store = new RecentMessageStore({
		now: () => {
			throw new Error('clock gone')
		}
	})
	const downloader = new ViewOnceDownloader(port, { recentMessages: store })
	const message = viewOnceMsg({ mediaKey: KEY, url: URL, directPath: DIRECT, fileSha256: SHA })
	const result = await downloader.downloadViewOnce(message)
	assert.equal(result.data.length, 3)
	assert.equal(calls.length, 1, 'the direct branch reached the download port')

	// When no branch yields media, the recorded store failure
	// is the verdict that explains the stale-copy fallback.
	const noMedia = viewOnceMsg({ mediaKey: KEY }, 'm2')
	await assert.rejects(
		() => downloader.downloadViewOnce(noMedia),
		(err) => err instanceof KernelError && typeof err.code === 'string' && err.code.length > 0
	)
})

// ---- item 27: HB-1018 add. 90 ------------------------------------------------------

const documentProto = (fileName) =>
	cat(
		fBytes(
			7,
			cat(
				fStr(1, URL),
				fStr(2, 'application/pdf'),
				fBytes(4, SHA),
				fVar(5, 1234),
				fBytes(7, KEY),
				fStr(8, fileName),
				fBytes(9, ENC),
				fStr(10, DIRECT)
			)
		)
	)

test('item 27 (HB-1018 add. 90): a traversal document fileName is replaced at parse and relays', () => {
	const parsed = parseMessageProto(documentProto('../../evil.sh'))
	assert.equal(parsed.content.document.fileName, 'evil.sh', 'the traversal segments never surface')
	const rebuilt = buildMessageProto(parsed.content)
	assert.equal(parseMessageProto(rebuilt).content.document.fileName, 'evil.sh')

	const windows = parseMessageProto(documentProto('..\\..\\evil.sh'))
	assert.equal(windows.content.document.fileName, 'evil.sh')

	const oversize = parseMessageProto(documentProto('a'.repeat(300)))
	assert.ok(oversize.content.document.fileName.length <= 255)
	assert.doesNotThrow(() => buildMessageProto(oversize.content))

	// Controls: a plain name stands verbatim; a name with no
	// usable segment takes the plain fallback.
	assert.equal(parseMessageProto(documentProto('report 2026.pdf')).content.document.fileName, 'report 2026.pdf')
	assert.equal(parseMessageProto(documentProto('../../')).content.document.fileName, 'file')
	assert.equal(parseMessageProto(documentProto('..')).content.document.fileName, 'file')
})

// ---- items 28 + 53: HB-982 add. 106 + add. 107 --------------------------------------

const imageProto = (fields) => cat(fBytes(3, cat(...fields)))

test('item 28 (HB-982 add. 106): directPath-only media derives its url at parse and relays', () => {
	const proto = imageProto([fBytes(4, SHA), fBytes(8, KEY), fBytes(9, ENC), fStr(11, DIRECT)])
	const parsed = parseMessageProto(proto)
	assert.equal(parsed.content.image.url, URL, 'the url is derived from the valid directPath on the default host')
	assert.equal(parsed.content.image.mimetype, 'image/jpeg', 'an absent mimetype takes the kind default')
	assert.equal(inspectMediaDownload(parsed).status, 'ready')
	const rebuilt = buildMessageProto(parsed.content)
	assert.equal(parseMessageProto(rebuilt).content.image.url, URL)
})

test('item 28 (HB-982 add. 106): an out-of-domain mimetype and a disagreeing url normalise at parse', () => {
	const proto = imageProto([
		fStr(1, 'https://mmg.whatsapp.net/v/other-blob'),
		fStr(2, 'text/html'),
		fBytes(4, SHA),
		fBytes(8, KEY),
		fBytes(9, ENC),
		fStr(11, DIRECT)
	])
	const parsed = parseMessageProto(proto)
	assert.equal(parsed.content.image.mimetype, 'image/jpeg', 'text/html is outside the image domain')
	assert.equal(parsed.content.image.url, URL, 'the directPath names the blob; the disagreeing url loses')
	assert.doesNotThrow(() => buildMessageProto(parsed.content))

	// Controls: an in-domain mimetype and an agreeing url stand verbatim.
	const clean = parseMessageProto(
		imageProto([fStr(1, URL), fStr(2, 'image/png'), fBytes(4, SHA), fBytes(8, KEY), fBytes(9, ENC), fStr(11, DIRECT)])
	)
	assert.equal(clean.content.image.mimetype, 'image/png')
	assert.equal(clean.content.image.url, URL)
})

test('item 53 (HB-982 add. 107): absent and short hashes surface incomplete, never fabricated', () => {
	// (a) no fileSha256 at all
	const noSha = parseMessageProto(imageProto([fStr(1, URL), fStr(2, 'image/jpeg'), fBytes(8, KEY), fStr(11, DIRECT)]))
	assert.equal(noSha.content.image.fileSha256, undefined, 'no empty digest is fabricated')
	const noShaVerdict = inspectMediaDownload(noSha)
	assert.equal(noShaVerdict.status, 'unavailable')
	assert.equal(noShaVerdict.reason, 'missing-media-hash')
	assert.equal(noShaVerdict.mediaType, 'image')

	// (b) a 16-byte fileSha256 reads as absent
	const shortSha = parseMessageProto(
		imageProto([fStr(1, URL), fStr(2, 'image/jpeg'), fBytes(4, new Uint8Array(16).fill(7)), fBytes(8, KEY), fStr(11, DIRECT)])
	)
	assert.equal(shortSha.content.image.fileSha256, undefined)
	assert.equal(inspectMediaDownload(shortSha).reason, 'missing-media-hash')

	// (c) a 16-byte fileEncSha256 reads as absent and the media relays
	const shortEnc = parseMessageProto(
		imageProto([fStr(1, URL), fStr(2, 'image/jpeg'), fBytes(4, SHA), fBytes(8, KEY), fBytes(9, new Uint8Array(16).fill(3)), fStr(11, DIRECT)])
	)
	assert.equal(shortEnc.content.image.fileEncSha256, undefined)
	assert.equal(inspectMediaDownload(shortEnc).status, 'ready')
	assert.doesNotThrow(() => buildMessageProto(shortEnc.content))

	// A wrong-length mediaKey takes the same domain.
	const shortKey = parseMessageProto(
		imageProto([fStr(1, URL), fStr(2, 'image/jpeg'), fBytes(4, SHA), fBytes(8, new Uint8Array(16).fill(9)), fStr(11, DIRECT)])
	)
	assert.equal(shortKey.content.image.mediaKey, undefined)
	assert.equal(inspectMediaDownload(shortKey).reason, 'missing-media-key')

	// Control: the complete record is ready and relays.
	const complete = parseMessageProto(
		imageProto([fStr(1, URL), fStr(2, 'image/jpeg'), fBytes(4, SHA), fBytes(8, KEY), fBytes(9, ENC), fStr(11, DIRECT)])
	)
	assert.equal(inspectMediaDownload(complete).status, 'ready')
	assert.doesNotThrow(() => buildMessageProto(complete.content))
})

test('item 53 (HB-982 add. 107): the inspector judges host-shaped hash gaps the same way', () => {
	const verdict = inspectMediaDownload({ imageMessage: { mediaKey: KEY, directPath: DIRECT, fileSha256: new Uint8Array(16) } })
	assert.equal(verdict.status, 'unavailable')
	assert.equal(verdict.reason, 'missing-media-hash')
	// The plaintext pair still earns ready without a key.
	const plain = inspectMediaDownload({ imageMessage: { directPath: DIRECT, fileSha256: SHA, fileEncSha256: SHA } })
	assert.equal(plain.status, 'ready')
})

// ---- item 52: HB-974 add. 34 ---------------------------------------------------------

const locationProto = (fields) => cat(fBytes(5, cat(...fields)))
const liveLocationProto = (fields) => cat(fBytes(18, cat(...fields)))

test('item 52 (HB-974 add. 34): absent coordinates produce no location content', () => {
	assert.throws(() => parseMessageProto(locationProto([fStr(3, 'Monas')])), hasCode('content/unknown-shape'))
	assert.throws(() => parseMessageProto(locationProto([fFixed64(1, -6.2)])), hasCode('content/unknown-shape'), 'one coordinate is not a location')
	assert.throws(() => parseMessageProto(liveLocationProto([fStr(6, 'on my way')])), hasCode('content/unknown-shape'))
	assert.throws(
		() => parseMessageProto(locationProto([fFixed64(1, Number.NaN), fFixed64(2, 106.8)])),
		hasCode('content/unknown-shape'),
		'a non-finite coordinate names no place'
	)
})

test('item 52 control: explicit coordinates — including 0,0 — parse and relay as sent', () => {
	const zero = parseMessageProto(locationProto([fFixed64(1, 0), fFixed64(2, 0)]))
	assert.deepEqual(zero.content.location, { latitude: 0, longitude: 0 })
	const named = parseMessageProto(locationProto([fFixed64(1, -6.2), fFixed64(2, 106.816666), fStr(3, 'Monas')]))
	assert.equal(named.content.location.latitude, -6.2)
	assert.equal(named.content.location.name, 'Monas')
	const rebuilt = buildMessageProto(named.content)
	assert.equal(parseMessageProto(rebuilt).content.location.longitude, 106.816666)
	const live = parseMessageProto(liveLocationProto([fFixed64(1, 1.5), fFixed64(2, 2.5), fStr(6, 'live')]))
	assert.equal(live.content.location.live, true)
	assert.equal(live.content.location.caption, 'live')
})

// ---- cross-check: parsed relay parity for the hash fixture ---------------------------

test('items 28+53 cross-check: a sha256 of the fixture bytes is not required to relay normalised media', () => {
	const digest = new Uint8Array(createHash('sha256').update('g4').digest())
	const proto = imageProto([fBytes(4, digest), fBytes(8, KEY), fStr(11, DIRECT)])
	const parsed = parseMessageProto(proto)
	assert.deepEqual(parsed.content.image.fileSha256, digest)
	assert.doesNotThrow(() => buildMessageProto(parsed.content))
})
