// fix307-c-media.test.mjs — Batch C regression tests: media byte
// surfaces (src/services/ogg-opus.ts, sticker.ts, sticker-exif.ts,
// status-stickers.ts).
//
// HB-801: a packet needing more than 255 Ogg segments had its
//   segment count truncated mod 256 into the one-byte page
//   field, corrupting the page. Oversize packets are now split
//   across continuation pages. (The oversize packet rides the
//   tags slot: since HB-801 add. 1 in fix308-c2-media, audio
//   frames over 1275 bytes are returned untouched instead of
//   regrouped, so a >255-segment packet can no longer be built
//   from audio frames.)
// HB-807: buildSticker checked the 5 MiB cap only on the SOURCE
//   bytes; the EXIF stamp could push the uploaded sticker past
//   the cap (26 B source + 6 MiB pack name uploaded 6,291,558 B).
// HB-817: buildMusicMessage / buildMusicSticker with
//   options: null threw a raw TypeError ('allowedHosts').
// HB-836: isMusicHostAllowed(url, null) threw a raw TypeError
//   ('length'); the requireMusicHostAllowed facet fabricated the
//   same crash instead of the structured not-allowed refusal.
// HB-837: parseOggOpusPackets(null) threw a raw TypeError.
// HB-838: isWebPBuffer(null) threw a raw TypeError — and with it
//   webpCanvasSize(null) and webpIsAnimated(null).
// HB-839: readWebpChunks(null) threw a raw TypeError.
//
// Fully offline and deterministic; fixtures are built locally.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { parseOggOpusPackets, repacketizeOggOpusToCode3 } from '../dist/esm/services/ogg-opus.js'
import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { buildSticker, STICKER_MAX_BYTES } from '../dist/esm/services/sticker.js'
import { isWebPBuffer, readWebpChunks, webpCanvasSize, webpIsAnimated } from '../dist/esm/services/sticker-exif.js'
import { buildMusicMessage, buildMusicSticker, isMusicHostAllowed } from '../dist/esm/services/status-stickers.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const isInvalidRequest = hasCode('service/invalid-request')

// ---- Ogg fixture helpers (independent of the implementation) ---------------------

const concat = (parts) => {
	let total = 0
	for (const part of parts) {
		total += part.length
	}

	const out = new Uint8Array(total)
	let offset = 0
	for (const part of parts) {
		out.set(part, offset)
		offset += part.length
	}

	return out
}

const FIXTURE_CRC_TABLE = (() => {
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

const stampFixtureCrc = (page) => {
	let crc = 0
	for (let i = 0; i < page.length; i++) {
		crc = (((crc << 8) >>> 0) ^ FIXTURE_CRC_TABLE[((crc >>> 24) & 0xff) ^ page[i]]) >>> 0
	}

	new DataView(page.buffer, page.byteOffset).setUint32(22, crc >>> 0, true)
	return page
}

/** One Ogg page carrying exactly one packet (fixture builder; CRC stamped — the parser verifies it since HB-801 addendum 4). */
const fixturePage = (headerType, granule, serial, sequence, packet) => {
	const segments = []
	let remaining = packet.length
	while (remaining >= 255) {
		segments.push(255)
		remaining -= 255
	}

	segments.push(remaining)
	const page = new Uint8Array(27 + segments.length + packet.length)
	page.set([0x4f, 0x67, 0x67, 0x53, 0, headerType], 0)
	const view = new DataView(page.buffer)
	view.setBigUint64(6, BigInt(granule), true)
	view.setUint32(14, serial, true)
	view.setUint32(18, sequence, true)
	page[26] = segments.length
	page.set(segments, 27)
	page.set(packet, 27 + segments.length)
	return stampFixtureCrc(page)
}

/** Walk a stream page by page, returning each page's header facts. */
const walkPages = (stream) => {
	const pages = []
	let offset = 0
	while (offset + 27 <= stream.length) {
		assert.equal(String.fromCharCode(stream[offset], stream[offset + 1], stream[offset + 2], stream[offset + 3]), 'OggS')
		const segmentCount = stream[offset + 26]
		let dataLength = 0
		for (let s = 0; s < segmentCount; s++) {
			dataLength += stream[offset + 27 + s]
		}

		pages.push({
			headerType: stream[offset + 5],
			granule: new DataView(stream.buffer, stream.byteOffset + offset).getBigInt64(6, true),
			sequence: new DataView(stream.buffer, stream.byteOffset + offset).getUint32(18, true),
			segmentCount
		})
		offset += 27 + segmentCount + dataLength
	}

	assert.equal(offset, stream.length, 'the walk consumes the stream exactly')
	return pages
}

const OPUS_HEAD = (() => {
	const head = new Uint8Array(19)
	head.set(new TextEncoder().encode('OpusHead'), 0)
	head[8] = 1 // version
	head[9] = 2 // channels
	head[10] = 0x38 // preSkip 312, LE
	head[11] = 0x01
	return head
})()
const OPUS_TAGS = concat([new TextEncoder().encode('OpusTags'), new Uint8Array(8)])
const TOC = 0x4c // config 9 (20 ms), stereo, code 0

const code0Packet = (frameIndex, dataLength) => {
	const packet = new Uint8Array(1 + dataLength)
	packet[0] = TOC
	for (let i = 0; i < dataLength; i++) {
		packet[1 + i] = (frameIndex * 31 + i) % 251
	}

	return packet
}

const code0Stream = (packets) => {
	const pages = [fixturePage(0x02, 0, 7, 0, OPUS_HEAD), fixturePage(0x00, 0, 7, 1, OPUS_TAGS)]
	packets.forEach((packet, index) => {
		pages.push(fixturePage(index === packets.length - 1 ? 0x04 : 0x00, 312 + (index + 1) * 960, 7, 2 + index, packet))
	})
	return concat(pages)
}

/** The code-3 packet the regrouping is documented to build for one group of frames. */
const expectedCode3Packet = (packets) => {
	const encodeLength = (length) => {
		if (length < 252) {
			return [length]
		}

		const first = 252 + (length % 4)
		return [first, Math.floor((length - first) / 4)]
	}
	const lengths = []
	for (let k = 0; k < packets.length - 1; k++) {
		lengths.push(...encodeLength(packets[k].length - 1))
	}

	return concat([new Uint8Array([(TOC & 0xfc) | 3, 0x80 | packets.length, ...lengths]), ...packets.map((packet) => packet.subarray(1))])
}

// ---- HB-801: oversize packets split across pages -----------------------------------

/** A page built from an explicit segment list (fixture builder for packets spanning pages). */
const rawPage = (headerType, granule, serial, sequence, segments, data) => {
	const page = new Uint8Array(27 + segments.length + data.length)
	page.set([0x4f, 0x67, 0x67, 0x53, 0, headerType], 0)
	const view = new DataView(page.buffer)
	view.setBigUint64(6, BigInt(granule), true)
	view.setUint32(14, serial, true)
	view.setUint32(18, sequence, true)
	page[26] = segments.length
	page.set(segments, 27)
	page.set(data, 27 + segments.length)
	return stampFixtureCrc(page)
}

/** Carry one packet across pages of at most 255 full segments (a real stream's shape for an oversize packet). */
const spannedPacketPages = (packet, granule, serial, sequenceStart) => {
	const pages = []
	let offset = 0
	let sequence = sequenceStart
	for (;;) {
		const remaining = packet.length - offset
		const isLast = remaining <= 255 * 255
		const take = isLast ? remaining : 255 * 255
		const segments = []
		let left = take
		while (left >= 255) {
			segments.push(255)
			left -= 255
		}

		if (isLast) {
			segments.push(left)
		}

		pages.push(rawPage(pages.length === 0 ? 0x00 : 0x01, isLast ? granule : -1, serial, sequence, segments, packet.subarray(offset, offset + take)))
		offset += take
		sequence += 1
		if (isLast) {
			return pages
		}
	}
}

// ---- HB-801: oversize packets split across pages -----------------------------------

test('HB-801: a packet over 255 segments is split across continuation pages, byte-exact', () => {
	// The oversize packet rides the tags slot: since HB-801
	// add. 1, audio frames over 1275 bytes are returned
	// untouched instead of regrouped, so a >255-segment packet
	// can no longer be built from audio frames — the page
	// splitter in buildOggPage is shared by every packet slot.
	const bigTags = concat([new TextEncoder().encode('OpusTags'), new Uint8Array(70_000)])
	const frames = [code0Packet(0, 100), code0Packet(1, 100), code0Packet(2, 100)]
	const input = concat([
		fixturePage(0x02, 0, 7, 0, OPUS_HEAD),
		...spannedPacketPages(bigTags, 0, 7, 1),
		...frames.map((packet, index) => fixturePage(index === frames.length - 1 ? 0x04 : 0x00, 312 + (index + 1) * 960, 7, 3 + index, packet))
	])
	const output = repacketizeOggOpusToCode3(input)
	const pages = walkPages(output)
	// Head + the tags packet split over 2 pages + one audio page.
	assert.equal(pages.length, 4)
	for (const [index, page] of pages.entries()) {
		assert.equal(page.sequence, index, 'page sequences are consecutive')
		assert.ok(page.segmentCount <= 255, 'no page carries more than 255 segments')
	}

	const tagsPages = pages.slice(1, 3)
	assert.equal(tagsPages[0].headerType & 0x01, 0, 'the first tags page is not a continuation')
	assert.equal(tagsPages[1].headerType & 0x01, 0x01, 'the second tags page is a continuation')
	assert.equal(tagsPages[0].granule, -1n, 'a non-completing page carries granule -1')
	assert.equal(tagsPages[1].granule, 0n, 'the completing page carries the granule')
	assert.equal(tagsPages[0].headerType & 0x04, 0, 'no early EOS')
	assert.equal(pages[3].granule, BigInt(312 + 3 * 960), 'the audio page carries its granule')
	assert.equal(pages[3].headerType & 0x04, 0x04, 'the audio page carries EOS')

	// The module's own parser reassembles exactly the packets that went in.
	const parsed = parseOggOpusPackets(output)
	assert.equal(parsed.packets.length, 3)
	assert.deepEqual(parsed.packets[0], OPUS_HEAD)
	assert.deepEqual(parsed.packets[1], bigTags)
	assert.deepEqual(parsed.packets[2], expectedCode3Packet(frames))
})

test('HB-801 control: a small packet still lands on a single page, unchanged', () => {
	const frames = [code0Packet(0, 100), code0Packet(1, 100), code0Packet(2, 100)]
	const output = repacketizeOggOpusToCode3(code0Stream(frames), 3)
	const pages = walkPages(output)
	assert.equal(pages.length, 3)
	assert.equal(pages[2].granule, BigInt(312 + 3 * 960))
	assert.equal(pages[2].headerType & 0x04, 0x04)
	const parsed = parseOggOpusPackets(output)
	assert.equal(parsed.packets.length, 3)
	assert.deepEqual(parsed.packets[2], expectedCode3Packet(frames))
})

// ---- HB-837: parser input guard -------------------------------------------------------

test('HB-837: parseOggOpusPackets refuses a non-bytes input structurally', () => {
	assert.throws(() => parseOggOpusPackets(null), hasCode('media/invalid-input'))
	assert.throws(() => parseOggOpusPackets(undefined), hasCode('media/invalid-input'))
	// Control: an empty byte string parses to no packets.
	assert.deepEqual(parseOggOpusPackets(new Uint8Array(0)), { packets: [], serial: 0, preSkip: 0, complete: true })
})

// ---- WebP fixture helpers ---------------------------------------------------------------

const chunkBytes = (fourCC, data) => {
	const out = new Uint8Array(8 + data.length + (data.length % 2))
	for (let i = 0; i < 4; i++) {
		out[i] = fourCC.charCodeAt(i)
	}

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

const vp8lWebP = (width, height) => {
	const bits = (width - 1) | ((height - 1) << 14)
	const data = new Uint8Array(6) /* batch 3.0.25 item 210: VP8L data byte past the header */
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, bits, true)
	return riffWrap([chunkBytes('VP8L', data)])
}

// ---- HB-838 / HB-839: sticker-exif guards --------------------------------------------

test('HB-838: isWebPBuffer and its dependents read non-bytes input as not-a-WebP', () => {
	assert.equal(isWebPBuffer(null), false)
	assert.equal(isWebPBuffer(undefined), false)
	assert.equal(webpCanvasSize(null), undefined)
	assert.equal(webpIsAnimated(null), false)
	// Controls: a real WebP still reads as one, with its canvas.
	const webp = vp8lWebP(64, 48)
	assert.equal(isWebPBuffer(webp), true)
	assert.deepEqual(webpCanvasSize(webp), { width: 64, height: 48 })
	assert.equal(webpIsAnimated(webp), false)
})

test('HB-839: readWebpChunks refuses a non-bytes input structurally', () => {
	assert.throws(() => readWebpChunks(null), isInvalidRequest)
	assert.throws(() => readWebpChunks(undefined), isInvalidRequest)
	// Control: a real WebP still splits into its chunks.
	const chunks = readWebpChunks(vp8lWebP(64, 64))
	assert.equal(chunks.length, 1)
	assert.equal(chunks[0].fourCC, 'VP8L')
})

// ---- HB-807: the sticker cap applies to the stamped bytes -------------------------------

test('HB-807: buildSticker refuses a sticker the EXIF stamp pushes past the cap', async () => {
	const uploads = []
	const upload = async (bytes, mediaType) => {
		uploads.push({ bytes, mediaType })
		return {
			url: 'https://mmg.whatsapp.net/m/abc',
			fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()),
			// HB-957 addendum 4: the descriptor's encrypted
			// hash is verified against the deterministic
			// encryption under its mediaKey — answer the
			// real one, like a conforming upload port.
			fileEncSha256: computeMediaEncSha256(new Uint8Array(32).fill(3), 'sticker', bytes),
			mediaKey: new Uint8Array(32).fill(3),
			directPath: '/m/abc',
			mediaKeyTimestamp: 1700000000
		}
	}
	const source = vp8lWebP(64, 64)
	assert.ok(source.length < STICKER_MAX_BYTES)
	await assert.rejects(() => buildSticker(upload, source, { pack: { packName: 'x'.repeat(6 * 1024 * 1024) } }), isInvalidRequest)
	assert.equal(uploads.length, 0, 'nothing was uploaded')
	// Control: a small pack stamps and uploads, under the cap.
	const built = await buildSticker(upload, source, { pack: { packName: 'Pack' } })
	assert.equal(uploads.length, 1)
	assert.ok(built.bytes.length <= STICKER_MAX_BYTES)
})

// ---- HB-817 / HB-836: music constructors -------------------------------------------------

const TRACK = { title: 'Song', url: 'https://example.test/song' }

test('HB-817: the music builders refuse null options structurally', () => {
	assert.throws(() => buildMusicMessage(TRACK, null), hasCode('content/sticker-invalid-input'))
	assert.throws(() => buildMusicSticker({ stickerRef: 'ref-1', music: TRACK }, null), hasCode('content/sticker-invalid-input'))
	// Control: valid options reach the recorded deferred refusal, not a guard.
	assert.throws(() => buildMusicMessage(TRACK, {}), hasCode('content/sticker-constructor-deferred'))
	assert.throws(() => buildMusicSticker({ stickerRef: 'ref-1', music: TRACK }, {}), hasCode('content/sticker-constructor-deferred'))
})

test('HB-836: isMusicHostAllowed reads a null allowlist as no allowlist (fail closed)', () => {
	assert.equal(isMusicHostAllowed('https://example.test/song', null), false)
	assert.equal(isMusicHostAllowed('https://example.test/song', undefined), false)
	// Controls: a real allowlist still matches exactly / by subdomain only.
	assert.equal(isMusicHostAllowed('https://example.test/song', ['example.test']), true)
	assert.equal(isMusicHostAllowed('https://sub.example.test/song', ['example.test']), true)
	assert.equal(isMusicHostAllowed('https://evil-example.test/song', ['example.test']), false)
	// Facet: through the builder, a null allowlist is the structured
	// not-allowed refusal, not a crash.
	assert.throws(() => buildMusicMessage(TRACK, { allowedHosts: null }), hasCode('content/music-host-not-allowed'))
})
