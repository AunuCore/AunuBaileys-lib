// Fix batch 3.0.6 Batch B — sticker: general WebP EXIF pack metadata
// (D-1100-A), the plain buildSticker/sendSticker helper, and the
// isLottie sticker flag (D-1076-A). Fully offline; the EXIF writer is
// verified with an independent in-test reader, and both golden
// vectors are the ones recorded in spec/content-catalog.md.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { stampSoundSha256IntoWebP } from '../dist/esm/services/sound-sticker.js'
import { buildSticker, inspectStickerWebp, sendSticker } from '../dist/esm/services/sticker.js'
import {
	buildStickerExifPayload,
	readSoundSha256FromWebP,
	readStickerExifFromWebP,
	writeStickerExifToWebP
} from '../dist/esm/services/sticker-exif.js'

const HASH_A = 'a'.repeat(64)
const HASH_B = '0123456789abcdef'.repeat(4)

const isInvalidRequest = (err) => err instanceof KernelError && err.code === 'service/invalid-request'
const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

// ---- WebP fixture builders (independent of the implementation) -------------------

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
	out.set([0x52, 0x49, 0x46, 0x46], 0) // 'RIFF'
	new DataView(out.buffer).setUint32(4, 4 + bodyLength, true)
	out.set([0x57, 0x45, 0x42, 0x50], 8) // 'WEBP'
	let cursor = 12
	for (const chunk of chunks) {
		out.set(chunk, cursor)
		cursor += chunk.length
	}

	return out
}

// Batch 3.0.25 amendment (item 210): a header-only VP8L
// body is no longer a lawful fixture — the payload
// carries one image-data byte past the 5-byte header.
const vp8lData = (width, height) => {
	const bits = (width - 1) | ((height - 1) << 14)
	const data = new Uint8Array(6)
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, bits, true)
	return data
}

/** A minimal lossless WebP carrying a VP8L chunk for the given canvas. */
const vp8lWebP = (width, height) => riffWrap([chunkBytes('VP8L', vp8lData(width, height))])

/** A minimal lossy WebP: 'VP8 ' chunk with the 0x9d 0x01 0x2a start code and 14-bit dimensions. */
const vp8WebP = (width, height) => {
	const data = new Uint8Array(10)
	// Batch 3.0.25 amendment (items 111/210): the frame
	// tag names a shown keyframe (show_frame=1) whose
	// frame size (7) fits the chunk.
	data[0] = 0x10 | (7 << 5)
	data[3] = 0x9d
	data[4] = 0x01
	data[5] = 0x2a
	new DataView(data.buffer).setUint16(6, width & 0x3fff, true)
	new DataView(data.buffer).setUint16(8, height & 0x3fff, true)
	return riffWrap([chunkBytes('VP8 ', data)])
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

/** A minimal extended WebP: VP8X followed by VP8L. */
const vp8xWebP = (width, height, flags = 0) =>
	riffWrap([chunkBytes('VP8X', vp8xData(width, height, flags)), chunkBytes('VP8L', vp8lData(width, height))])

/** An animated extended WebP: VP8X animation flag + ANIM + one full-canvas ANMF frame. */
// HB-1037 addendum 3 (G50): the animated fixture carries a
// real ANMF frame — a bare flag/ANIM over a top-level image
// is an incoherent container with no canvas verdict.
const animWebP = (width, height) => {
	const frameHeader = new Uint8Array(16)
	const put24 = (at, value) => {
		frameHeader[at] = value & 0xff
		frameHeader[at + 1] = (value >> 8) & 0xff
		frameHeader[at + 2] = (value >> 16) & 0xff
	}
	put24(6, width - 1)
	put24(9, height - 1)
	frameHeader[12] = 100
	const frame = chunkBytes('ANMF', new Uint8Array([...frameHeader, ...chunkBytes('VP8L', vp8lData(width, height))]))
	return riffWrap([chunkBytes('VP8X', vp8xData(width, height, 0x02)), chunkBytes('ANIM', new Uint8Array(6)), frame])
}

// ---- Independent EXIF reader -------------------------------------------------------

const readChunks = (webp) => {
	const chunks = []
	let offset = 12
	while (offset + 8 <= webp.length) {
		const fourCC = String.fromCharCode(webp[offset], webp[offset + 1], webp[offset + 2], webp[offset + 3])
		const size = new DataView(webp.buffer, webp.byteOffset).getUint32(offset + 4, true)
		chunks.push({ fourCC, data: webp.subarray(offset + 8, offset + 8 + size) })
		offset += 8 + size + (size % 2)
	}

	return chunks
}

/** Parses the TIFF/EXIF structure from scratch and returns the JSON payload object. */
const readExifJson = (webp) => {
	const exif = readChunks(webp).find((chunk) => chunk.fourCC === 'EXIF')?.data
	assert.ok(exif, 'an EXIF chunk is present')
	const view = new DataView(exif.buffer, exif.byteOffset)
	const ifdOffset = view.getUint32(4, true)
	const entry = ifdOffset + 2
	const length = view.getUint32(entry + 4, true)
	const valueOffset = view.getUint32(entry + 8, true)
	return JSON.parse(new TextDecoder().decode(exif.subarray(valueOffset, valueOffset + length)))
}

// ---- D-1100-A: EXIF payload golden vector ---------------------------------------------

test('D-1100-A: buildStickerExifPayload matches the recorded sticker-exif-pack golden vector', () => {
	const payload = buildStickerExifPayload({
		packId: 'pack1',
		packName: 'Pack One',
		packPublisher: 'Publisher',
		emojis: ['😀']
	})
	assert.equal(
		Buffer.from(payload).toString('hex'),
		'49492a0008000000010041570700710000001a000000000000007b22737469636b65722d7061636b2d6964223a227061636b31222c22737469636b65722d7061636b2d6e616d65223a225061636b204f6e65222c22737469636b65722d7061636b2d7075626c6973686572223a225075626c6973686572222c22656d6f6a6973223a5b22f09f9880225d7d'
	)
})

test('D-1100-A: pack metadata round-trips through a WebP (write then read)', () => {
	const data = { packId: 'pack-42', packName: 'Paket Lucu', packPublisher: 'AunuCore', emojis: ['😀', '🔥', '✨'] }
	const written = writeStickerExifToWebP(vp8lWebP(64, 64), data)
	// The wire document carries the recorded key names.
	assert.deepEqual(readExifJson(written), {
		'sticker-pack-id': 'pack-42',
		'sticker-pack-name': 'Paket Lucu',
		'sticker-pack-publisher': 'AunuCore',
		emojis: ['😀', '🔥', '✨']
	})
	// And the module reader surfaces the caller-side shape.
	assert.deepEqual(readStickerExifFromWebP(written), data)
	// Rewriting replaces the EXIF instead of stacking a second chunk.
	const rewritten = writeStickerExifToWebP(written, { packId: 'pack-43' })
	assert.equal(readChunks(rewritten).filter((chunk) => chunk.fourCC === 'EXIF').length, 1)
	assert.deepEqual(readStickerExifFromWebP(rewritten), { packId: 'pack-43' })
})

test('D-1100-A: pack metadata and sound-sha256 share one EXIF document', () => {
	const written = writeStickerExifToWebP(vp8xWebP(32, 32), {
		packId: 'pack-7',
		packName: 'Bersuara',
		soundSha256: HASH_B.toUpperCase()
	})
	assert.deepEqual(readExifJson(written), {
		'sticker-pack-id': 'pack-7',
		'sticker-pack-name': 'Bersuara',
		'sound-sha256': HASH_B
	})
	assert.deepEqual(readStickerExifFromWebP(written), { packId: 'pack-7', packName: 'Bersuara', soundSha256: HASH_B })
	assert.equal(readSoundSha256FromWebP(written), HASH_B)
})

test('D-1100-A: the receive reader surfaces the sound hash of a stamped sound sticker', () => {
	const stamped = stampSoundSha256IntoWebP(vp8lWebP(48, 48), HASH_A)
	assert.equal(readSoundSha256FromWebP(stamped), HASH_A)
	assert.deepEqual(readStickerExifFromWebP(stamped), { soundSha256: HASH_A })
	// A plain sticker without EXIF reads as no metadata, never a throw.
	assert.equal(readStickerExifFromWebP(vp8lWebP(48, 48)), undefined)
	assert.equal(readSoundSha256FromWebP(vp8lWebP(48, 48)), undefined)
})

test('D-1100-A: EXIF writer validation rejects bad metadata with structured errors', () => {
	assert.throws(() => buildStickerExifPayload({}), isInvalidRequest)
	assert.throws(() => buildStickerExifPayload(null), isInvalidRequest)
	assert.throws(() => buildStickerExifPayload('pack'), isInvalidRequest)
	assert.throws(() => buildStickerExifPayload({ packId: '' }), isInvalidRequest)
	assert.throws(() => buildStickerExifPayload({ packName: 42 }), isInvalidRequest)
	assert.throws(() => buildStickerExifPayload({ emojis: '😀' }), isInvalidRequest)
	assert.throws(() => buildStickerExifPayload({ emojis: ['😀', 7] }), isInvalidRequest)
	assert.throws(() => buildStickerExifPayload({ soundSha256: 'abc' }), isInvalidRequest)
	assert.throws(() => writeStickerExifToWebP(new Uint8Array([1, 2, 3]), { packId: 'x' }), isInvalidRequest)
})

test('D-1100-A: the receive reader never throws on malformed or hostile EXIF', () => {
	// Not a WebP at all.
	assert.equal(readStickerExifFromWebP(new Uint8Array([0x89, 0x50, 0x4e, 0x47])), undefined)
	assert.equal(readStickerExifFromWebP('not bytes'), undefined)
	// An EXIF chunk whose payload is not JSON.
	const garbage = riffWrap([chunkBytes('VP8X', vp8xData(8, 8, 0x08)), chunkBytes('EXIF', new TextEncoder().encode('II*\0........'))])
	assert.equal(readStickerExifFromWebP(garbage), undefined)
	// A TIFF wrapper whose declared value overruns the payload.
	const overrun = buildStickerExifPayload({ packId: 'pack1' }).slice()
	new DataView(overrun.buffer).setUint32(14, 99999, true)
	const overrunWebp = riffWrap([chunkBytes('VP8X', vp8xData(8, 8, 0x08)), chunkBytes('EXIF', overrun)])
	assert.equal(readStickerExifFromWebP(overrunWebp), undefined)
	// Batch 3.0.24 item 104 (HB-1037 addendum 8): the EXIF read
	// stands on container coherence — an imageless VP8X+EXIF
	// container is one this tree itself rejects, so its metadata
	// no longer surfaces (still without throwing). The per-field
	// dropping below is therefore exercised on a coherent
	// container carrying its VP8L image chunk.
	const imageless = riffWrap([
		chunkBytes('VP8X', vp8xData(8, 8, 0x08)),
		chunkBytes('EXIF', buildRawExif({ 'sticker-pack-id': 'pack-9' }))
	])
	assert.equal(readStickerExifFromWebP(imageless), undefined)
	// Wrong-typed fields are dropped per field; a document with only
	// wrong-typed fields reads as no metadata.
	const wrongTypes = riffWrap([
		chunkBytes('VP8X', vp8xData(8, 8, 0x08)),
		chunkBytes('VP8L', vp8lData(8, 8)),
		chunkBytes('EXIF', buildRawExif({ 'sticker-pack-id': 42, emojis: '😀' }))
	])
	assert.equal(readStickerExifFromWebP(wrongTypes), undefined)
	const mixed = riffWrap([
		chunkBytes('VP8X', vp8xData(8, 8, 0x08)),
		chunkBytes('VP8L', vp8lData(8, 8)),
		chunkBytes('EXIF', buildRawExif({ 'sticker-pack-id': 'pack-9', emojis: '😀' }))
	])
	assert.deepEqual(readStickerExifFromWebP(mixed), { packId: 'pack-9' })
})

/** Builds an EXIF payload over an arbitrary JSON document (test-side, independent). */
function buildRawExif(document) {
	const payload = new TextEncoder().encode(JSON.stringify(document))
	const exif = new Uint8Array(26 + payload.length)
	exif[0] = 0x49
	exif[1] = 0x49
	exif[2] = 0x2a
	new DataView(exif.buffer).setUint32(4, 8, true)
	exif[8] = 1
	exif[10] = 0x41
	exif[11] = 0x57
	exif[12] = 7
	new DataView(exif.buffer).setUint32(14, payload.length, true)
	new DataView(exif.buffer).setUint32(18, 26, true)
	exif.set(payload, 26)
	return exif
}

// ---- Plain sticker helper ----------------------------------------------------------------

test('helper: inspectStickerWebp probes canvas and animation from the bytes themselves', () => {
	assert.deepEqual(inspectStickerWebp(vp8lWebP(64, 32)), { width: 64, height: 32, isAnimated: false })
	assert.deepEqual(inspectStickerWebp(vp8WebP(200, 100)), { width: 200, height: 100, isAnimated: false })
	assert.deepEqual(inspectStickerWebp(vp8xWebP(100, 50)), { width: 100, height: 50, isAnimated: false })
	assert.deepEqual(inspectStickerWebp(animWebP(100, 50)), { width: 100, height: 50, isAnimated: true })
	assert.deepEqual(inspectStickerWebp(animWebP(24, 24)), { width: 24, height: 24, isAnimated: true })
})

test('helper: inspectStickerWebp rejects non-WebP and canvas-less input with structured errors', () => {
	const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
	assert.throws(() => inspectStickerWebp(png), isInvalidRequest)
	assert.throws(() => inspectStickerWebp(new Uint8Array(0)), isInvalidRequest)
	assert.throws(() => inspectStickerWebp('webp'), isInvalidRequest)
	const junk = riffWrap([chunkBytes('JUNK', new Uint8Array([1, 2, 3, 4]))])
	assert.throws(() => inspectStickerWebp(junk), isInvalidRequest)
})

// HB-957 addendum 2 fixture amendment: upload ports answer
// the SHA-256 of the bytes they received.
const sha256Of = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
const sha = new Uint8Array(32).fill(0x11)
const enc = new Uint8Array(32).fill(0x22)
const mkey = new Uint8Array(32).fill(0x33)
// Batch 3.0.25 amendment (item 76): upload answers carry
// the enc hash their mediaKey actually produces over the
// uploaded bytes — a fabricated enc hash is now refused.
const encOf = (bytes) => computeMediaEncSha256(mkey, 'sticker', bytes)
const uploadDescriptor = {
	url: 'https://mmg.whatsapp.net/m/abc',
	fileSha256: sha,
	fileEncSha256: enc,
	mediaKey: mkey,
	directPath: '/m/abc',
	mediaKeyTimestamp: 1700000000
}

const makePorts = () => {
	const uploads = []
	const sent = []
	const upload = async (bytes, mediaType, options) => {
		uploads.push({ bytes, mediaType, options })
		return { ...uploadDescriptor, fileSha256: sha256Of(bytes), fileEncSha256: encOf(bytes) }
	}
	const sender = {
		send: async (jid, content) => {
			sent.push({ jid, content })
			return { id: 'MSG1' }
		}
	}
	return { uploads, sent, upload, sender }
}

test('helper: buildSticker uploads the raw WebP and stamps the probed metadata onto the content', async () => {
	const { uploads, upload } = makePorts()
	const bytes = animWebP(120, 90)
	const built = await buildSticker(upload, bytes)
	assert.equal(uploads.length, 1)
	assert.equal(uploads[0].mediaType, 'sticker')
	assert.deepEqual(uploads[0].bytes, bytes, 'without pack metadata the uploaded bytes are the caller bytes')
	const expectedSticker = {
		url: 'https://mmg.whatsapp.net/m/abc',
		mimetype: 'image/webp',
		fileSha256: sha256Of(bytes),
		fileEncSha256: encOf(bytes),
		mediaKey: mkey,
		directPath: '/m/abc',
		fileLength: bytes.length,
		mediaKeyTimestamp: 1700000000,
		width: 120,
		height: 90,
		isAnimated: true
	}
	assert.deepEqual(built.sticker, expectedSticker)
	assert.deepEqual(built.content, { sticker: expectedSticker })
	assert.deepEqual(built.protoBytes, buildMessageProto({ sticker: expectedSticker }))
	assert.deepEqual(built.info, { width: 120, height: 90, isAnimated: true })
})

test('helper: buildSticker with pack metadata stamps the EXIF before upload', async () => {
	const { uploads, upload } = makePorts()
	const pack = { packId: 'pack-42', packName: 'Paket Lucu', packPublisher: 'AunuCore', emojis: ['😀'] }
	const built = await buildSticker(upload, vp8lWebP(64, 64), { pack })
	assert.deepEqual(readStickerExifFromWebP(uploads[0].bytes), pack)
	assert.deepEqual(built.bytes, uploads[0].bytes)
	assert.equal(built.sticker.fileLength, uploads[0].bytes.length)
	assert.equal(built.sticker.width, 64)
	assert.equal(built.sticker.height, 64)
	assert.equal(built.sticker.isAnimated, undefined)
})

test('helper: sendSticker delivers through the sender port and flags newsletter uploads', async () => {
	const { uploads, sent, upload, sender } = makePorts()
	const bytes = vp8lWebP(32, 32)
	const built = await sendSticker(sender, '120363025123456@newsletter', bytes, upload)
	assert.deepEqual(uploads[0].options, { newsletter: true })
	assert.equal(sent.length, 1)
	assert.equal(sent[0].jid, '120363025123456@newsletter')
	assert.deepEqual(sent[0].content, built.content)

	const chat = makePorts()
	await sendSticker(chat.sender, '628111@s.whatsapp.net', bytes, chat.upload)
	assert.equal(chat.uploads[0].options, undefined, 'a chat target passes no newsletter flag')
	assert.equal(chat.sent[0].jid, '628111@s.whatsapp.net')
})

test('helper: buildSticker/sendSticker surface port and validation failures as structured errors', async () => {
	const bytes = vp8lWebP(16, 16)
	await assert.rejects(() => buildSticker(null, bytes), hasCode('service/sticker-no-upload'))
	const failingUpload = async () => {
		throw new Error('port down')
	}
	await assert.rejects(() => buildSticker(failingUpload, bytes), hasCode('service/sticker-upload-failed'))
	const badDescriptorUpload = async () => ({ url: 'https://mmg.whatsapp.net/m/abc' })
	await assert.rejects(() => buildSticker(badDescriptorUpload, bytes), isInvalidRequest)
	const { upload, sender } = makePorts()
	await assert.rejects(() => sendSticker(null, '628111@s.whatsapp.net', bytes, upload), hasCode('service/sticker-no-sender'))
	await assert.rejects(() => sendSticker(sender, '', bytes, upload), isInvalidRequest)
	await assert.rejects(() => buildSticker(upload, bytes, { mentions: ['ok@s.whatsapp.net', 42] }), isInvalidRequest)
	await assert.rejects(() => buildSticker(upload, bytes, { isLottie: 'yes' }), isInvalidRequest)
})

// ---- D-1076-A: isLottie ---------------------------------------------------------------------

const lottieBase = {
	url: 'https://mmg.whatsapp.net/m/abc',
	mimetype: 'image/webp',
	fileSha256: sha,
	fileEncSha256: enc,
	mediaKey: mkey,
	directPath: '/m/abc',
	fileLength: 1234,
	mediaKeyTimestamp: 1700000000,
	height: 512,
	width: 512
}

test('D-1076-A: isLottie encodes as StickerMessage field 21 (recorded sticker-lottie vector)', () => {
	const bytes = buildMessageProto({ sticker: { ...lottieBase, isLottie: true } })
	assert.equal(
		Buffer.from(bytes).toString('hex'),
		'd201ac010a1e68747470733a2f2f6d6d672e77686174736170702e6e65742f6d2f6162632a0a696d6167652f776562701220111111111111111111111111111111111111111111111111111111111111111148d209222033333333333333333333333333333333333333333333333333333333333333331a20222222222222222222222222222222222222222222222222222222222222222242062f6d2f6162635080e2cfaa06308004388004a80101'
	)
	// Without the flag the encoding is exactly the sticker-basic vector.
	const plain = buildMessageProto({ sticker: lottieBase })
	assert.equal(
		Buffer.from(plain).toString('hex'),
		'd201a9010a1e68747470733a2f2f6d6d672e77686174736170702e6e65742f6d2f6162632a0a696d6167652f776562701220111111111111111111111111111111111111111111111111111111111111111148d209222033333333333333333333333333333333333333333333333333333333333333331a20222222222222222222222222222222222222222222222222222222222222222242062f6d2f6162635080e2cfaa06308004388004'
	)
})

test('D-1076-A: parseMessageProto surfaces isLottie and omits it when unset', () => {
	const parsed = parseMessageProto(buildMessageProto({ sticker: { ...lottieBase, isLottie: true } }))
	assert.equal(parsed.content.sticker.isLottie, true)
	const plain = parseMessageProto(buildMessageProto({ sticker: lottieBase }))
	assert.equal('isLottie' in plain.content.sticker, false)
})
