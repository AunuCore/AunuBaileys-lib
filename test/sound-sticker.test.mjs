// Sound sticker pipeline tests: the pure EXIF stamp is verified with
// an independent in-test EXIF reader (not the writer's own logic), and
// the convenience sender is verified against fixed upload/sender
// stubs whose assembled content must encode exactly like a
// hand-built stickerAudio content value.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import {
	buildSoundSticker,
	computeSoundSha256,
	sendSoundSticker,
	stampSoundSha256IntoWebP
} from '../dist/esm/services/sound-sticker.js'

const HASH_A = 'a'.repeat(64)
const HASH_B = '0123456789abcdef'.repeat(4)

const isInvalidRequest = (err) => err instanceof KernelError && err.code === 'service/invalid-request'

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

/** A minimal lossless WebP carrying a VP8L chunk for the given canvas. */
// Batch 3.0.25 amendment (item 210): the VP8L payload
// carries one image-data byte past its 5-byte header.
const vp8lWebP = (width, height) => {
	const bits = (width - 1) | ((height - 1) << 14)
	const data = new Uint8Array(6)
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, bits, true)
	return riffWrap([chunkBytes('VP8L', data)])
}

/** A minimal extended WebP: VP8X (flags cleared) followed by VP8L. */
const vp8xWebP = (width, height) => {
	const vp8x = new Uint8Array(10)
	new DataView(vp8x.buffer).setUint32(4, width - 1, true)
	const heightBytes = new Uint8Array(4)
	new DataView(heightBytes.buffer).setUint32(0, height - 1, true)
	vp8x.set(heightBytes.subarray(0, 3), 7)
	const bits = (width - 1) | ((height - 1) << 14)
	const vp8l = new Uint8Array(6)
	vp8l[0] = 0x2f
	new DataView(vp8l.buffer).setUint32(1, bits, true)
	return riffWrap([chunkBytes('VP8X', vp8x), chunkBytes('VP8L', vp8l)])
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
	assert.equal(String.fromCharCode(exif[0], exif[1]), 'II')
	const view = new DataView(exif.buffer, exif.byteOffset)
	assert.equal(view.getUint16(2, true), 0x2a)
	const ifdOffset = view.getUint32(4, true)
	assert.equal(view.getUint16(ifdOffset, true), 1)
	const entry = ifdOffset + 2
	assert.equal(view.getUint16(entry, true), 0x5741)
	assert.equal(view.getUint16(entry + 2, true), 7)
	const length = view.getUint32(entry + 4, true)
	const valueOffset = view.getUint32(entry + 8, true)
	const text = new TextDecoder().decode(exif.subarray(valueOffset, valueOffset + length))
	return JSON.parse(text)
}

// ---- computeSoundSha256 --------------------------------------------------------------

test('computeSoundSha256 matches the published SHA-256 test vectors', () => {
	assert.equal(
		computeSoundSha256(new TextEncoder().encode('abc')),
		'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
	)
	assert.equal(computeSoundSha256(new Uint8Array(0)), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
	assert.throws(() => computeSoundSha256('abc'), isInvalidRequest)
})

// ---- stampSoundSha256IntoWebP ----------------------------------------------------------

test('stamp writes a readable sound-sha256 EXIF and synthesises a VP8X header for a plain VP8L WebP', () => {
	const stamped = stampSoundSha256IntoWebP(vp8lWebP(64, 32), HASH_A)
	assert.deepEqual(readExifJson(stamped), { 'sound-sha256': HASH_A })
	const chunks = readChunks(stamped)
	assert.equal(chunks[0].fourCC, 'VP8X')
	assert.equal(chunks[0].data[0] & 0x08, 0x08, 'the VP8X EXIF flag is set')
	const view = new DataView(chunks[0].data.buffer, chunks[0].data.byteOffset)
	const widthMinusOne = view.getUint8(4) | (view.getUint8(5) << 8) | (view.getUint8(6) << 16)
	const heightMinusOne = view.getUint8(7) | (view.getUint8(8) << 8) | (view.getUint8(9) << 16)
	assert.equal(widthMinusOne, 63)
	assert.equal(heightMinusOne, 31)
	assert.equal(chunks[chunks.length - 1].fourCC, 'EXIF')
	assert.equal(new DataView(stamped.buffer).getUint32(4, true), stamped.length - 8, 'the RIFF size is rebuilt')
})

test('stamp sets the EXIF flag on an existing VP8X header without changing its canvas', () => {
	const stamped = stampSoundSha256IntoWebP(vp8xWebP(100, 50), HASH_B)
	assert.deepEqual(readExifJson(stamped), { 'sound-sha256': HASH_B })
	const chunks = readChunks(stamped)
	assert.equal(chunks.filter((chunk) => chunk.fourCC === 'VP8X').length, 1)
	assert.equal(chunks[0].data[0] & 0x08, 0x08)
	const view = new DataView(chunks[0].data.buffer, chunks[0].data.byteOffset)
	assert.equal(view.getUint32(4, true) & 0xffffff, 99)
})

test('stamp is idempotent and a second stamp with a new hash replaces the EXIF cleanly', () => {
	const original = vp8lWebP(16, 16)
	const once = stampSoundSha256IntoWebP(original, HASH_A)
	assert.deepEqual(stampSoundSha256IntoWebP(once, HASH_A), once)
	const replaced = stampSoundSha256IntoWebP(once, HASH_B)
	assert.deepEqual(replaced, stampSoundSha256IntoWebP(original, HASH_B))
	assert.deepEqual(readExifJson(replaced), { 'sound-sha256': HASH_B })
	assert.equal(readChunks(replaced).filter((chunk) => chunk.fourCC === 'EXIF').length, 1)
})

test('stamp normalises an uppercase hash to lowercase in the EXIF payload', () => {
	const stamped = stampSoundSha256IntoWebP(vp8lWebP(8, 8), HASH_B.toUpperCase())
	assert.deepEqual(readExifJson(stamped), { 'sound-sha256': HASH_B })
})

test('stamp rejects non-WebP input and malformed hashes with structured errors', () => {
	const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
	assert.throws(() => stampSoundSha256IntoWebP(png, HASH_A), isInvalidRequest)
	assert.throws(() => stampSoundSha256IntoWebP(new Uint8Array([0x52, 0x49]), HASH_A), isInvalidRequest)
	assert.throws(() => stampSoundSha256IntoWebP(vp8lWebP(8, 8), 'abc'), isInvalidRequest)
	assert.throws(() => stampSoundSha256IntoWebP(vp8lWebP(8, 8), 'z'.repeat(64)), isInvalidRequest)
	assert.throws(() => stampSoundSha256IntoWebP(vp8lWebP(8, 8), HASH_A.slice(0, 63)), isInvalidRequest)
})

test('stamp rejects malformed WebP chunk layouts with structured errors', () => {
	// A chunk whose declared size overruns the file.
	const overrun = vp8lWebP(8, 8).slice()
	new DataView(overrun.buffer).setUint32(16, 9999, true)
	assert.throws(() => stampSoundSha256IntoWebP(overrun, HASH_A), isInvalidRequest)
	// A VP8X chunk shorter than the 10-byte header.
	const shortVp8x = riffWrap([chunkBytes('VP8X', new Uint8Array(4)), chunkBytes('VP8L', new Uint8Array(5))])
	assert.throws(() => stampSoundSha256IntoWebP(shortVp8x, HASH_A), isInvalidRequest)
	// No VP8X and a first chunk from which no canvas size can be read.
	const unknown = riffWrap([chunkBytes('JUNK', new Uint8Array([1, 2, 3, 4]))])
	assert.throws(() => stampSoundSha256IntoWebP(unknown, HASH_A), isInvalidRequest)
})

// ---- Convenience sender ------------------------------------------------------------------

// HB-957 addendum 2 fixture amendment: upload ports answer
// the SHA-256 of the bytes they received.
const sha256Of = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
const sha = new Uint8Array(32).fill(0x11)
const enc = new Uint8Array(32).fill(0x22)
const mkey = new Uint8Array(32).fill(0x33)
// Batch 3.0.25 amendment (item 76): upload answers carry
// the enc hash their mediaKey produces over the bytes.
const encOf = (bytes, mediaType) => computeMediaEncSha256(mkey, mediaType, bytes)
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
	const upload = async (bytes, mediaType) => {
		uploads.push({ bytes, mediaType })
		return { ...uploadDescriptor, fileSha256: sha256Of(bytes), fileEncSha256: encOf(bytes, mediaType) }
	}
	const sender = {
		send: async (jid, content) => {
			sent.push({ jid, content })
			return { id: 'MSG1' }
		}
	}
	return { uploads, sent, upload, sender }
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
	// 300 code-0 packets of 960 samples: a 6-second stream,
	// so the seconds claims below stay within the probed
	// duration (HB-1041 addendum 2).
	const pages = [page(0x02, 0, 0, head), page(0x00, 0, 1, tags)]
	for (let i = 0; i < 300; i++) {
		pages.push(page(i === 299 ? 0x04 : 0x00, 960 * (i + 1), 2 + i, new Uint8Array([8, i & 0xff, 2, 3])))
	}
	return new Uint8Array(pages.flatMap((entry) => [...entry]))
})()

test('sendSoundSticker stamps, uploads sticker+ptt and sends content that encodes as the sticker-audio construction', async () => {
	const { uploads, sent, upload, sender } = makePorts()
	const sticker = vp8lWebP(32, 32)
	const audio = oggAudio
	// HB-1041 addendum 6 (batch 3.0.23 item 49): the claim must
	// sit in the probed rounding band — the 6-second audio takes
	// seconds:6, not the former below-floor 3.
	const result = await sendSoundSticker(sender, '628111@s.whatsapp.net', sticker, audio, upload, {
		seconds: 6,
		ptt: true,
		mentions: ['628333@s.whatsapp.net']
	})
	const hash = computeSoundSha256(audio)
	assert.equal(result.soundSha256, hash)
	// The sticker upload carries the EXIF-stamped WebP; the audio upload is a ptt upload.
	assert.equal(uploads.length, 2)
	assert.equal(uploads[0].mediaType, 'sticker')
	assert.deepEqual(uploads[0].bytes, stampSoundSha256IntoWebP(sticker, hash))
	assert.deepEqual(readExifJson(uploads[0].bytes), { 'sound-sha256': hash })
	assert.equal(uploads[1].mediaType, 'ptt')
	assert.deepEqual(uploads[1].bytes, audio)
	// The sent content is the assembled stickerAudio, and its encoding
	// equals a hand-built sticker-audio construction over the same
	// descriptors (the sticker-audio-basic shape).
	assert.equal(sent.length, 1)
	assert.equal(sent[0].jid, '628111@s.whatsapp.net')
	const expected = {
		stickerAudio: {
			sticker: {
				url: 'https://mmg.whatsapp.net/m/abc',
				mimetype: 'image/webp',
				fileSha256: sha256Of(uploads[0].bytes),
				fileEncSha256: encOf(uploads[0].bytes, 'sticker'),
				mediaKey: mkey,
				directPath: '/m/abc',
				fileLength: uploads[0].bytes.length,
				mediaKeyTimestamp: 1700000000,
				// HB-1041: the canvas facts are probed from the
				// sticker bytes — this static 32x32 VP8L stamps
				// width/height and no animation claim.
				width: 32,
				height: 32
			},
			audio: {
				url: 'https://mmg.whatsapp.net/m/abc',
				mimetype: 'audio/ogg; codecs=opus',
				fileSha256: sha256Of(audio),
				fileEncSha256: encOf(audio, 'ptt'),
				mediaKey: mkey,
				directPath: '/m/abc',
				fileLength: audio.length,
				mediaKeyTimestamp: 1700000000,
				seconds: 6,
				ptt: true
			},
			soundSha256: hash,
			mentions: ['628333@s.whatsapp.net']
		}
	}
	assert.deepEqual(sent[0].content, expected)
	assert.deepEqual(result.protoBytes, buildMessageProto(expected))
})

test('D-1768-A: a newsletter target passes the newsletter flag to both uploads; a chat target passes none', async () => {
	const calls = []
	const recordingUpload = async (bytes, mediaType, options) => {
		calls.push({ mediaType, options })
		return { ...uploadDescriptor, fileSha256: sha256Of(bytes), fileEncSha256: encOf(bytes, mediaType) }
	}
	const sent = []
	const sender = {
		send: async (jid, content) => {
			sent.push({ jid, content })
			return { id: 'MSG1' }
		}
	}
	const sticker = vp8lWebP(16, 16)
	const audio = oggAudio
	await sendSoundSticker(sender, '120363025123456@newsletter', sticker, audio, recordingUpload, { ptt: true })
	assert.deepEqual(
		calls.map((call) => [call.mediaType, call.options]),
		[
			['sticker', { newsletter: true }],
			['ptt', { newsletter: true }]
		],
		'both uploads (sticker + ptt) carry the newsletter flag for a channel target'
	)
	assert.equal(sent[0].jid, '120363025123456@newsletter')

	calls.length = 0
	await sendSoundSticker(sender, '628111@s.whatsapp.net', sticker, audio, recordingUpload, { ptt: true })
	assert.deepEqual(
		calls.map((call) => [call.mediaType, call.options]),
		[
			['sticker', undefined],
			['ptt', undefined]
		],
		'a chat target passes no flag — behaviour unchanged'
	)
})

test('buildSoundSticker uploads audio as audio (not ptt) when the ptt option is unset', async () => {
	const { uploads, upload } = makePorts()
	const built = await buildSoundSticker(upload, vp8lWebP(8, 8), oggAudio)
	assert.equal(uploads[1].mediaType, 'audio')
	assert.equal(built.audio.ptt, undefined)
	assert.equal(built.content.stickerAudio.soundSha256, computeSoundSha256(oggAudio))
})

test('sound sticker validation rejects bad options and media before any upload', async () => {
	const { uploads, upload, sender } = makePorts()
	const sticker = vp8lWebP(8, 8)
	const audio = oggAudio
	await assert.rejects(() => buildSoundSticker(upload, sticker, audio, { seconds: -1 }), isInvalidRequest)
	await assert.rejects(() => buildSoundSticker(upload, sticker, audio, { seconds: Number.NaN }), isInvalidRequest)
	await assert.rejects(() => buildSoundSticker(upload, sticker, audio, { maxSeconds: 0 }), isInvalidRequest)
	await assert.rejects(() => buildSoundSticker(upload, sticker, audio, { seconds: 10, maxSeconds: 5 }), isInvalidRequest)
	await assert.rejects(() => buildSoundSticker(upload, sticker, audio, { mentions: ['ok@s.whatsapp.net', 42] }), isInvalidRequest)
	await assert.rejects(() => buildSoundSticker(upload, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]), audio), isInvalidRequest)
	await assert.rejects(() => buildSoundSticker(upload, sticker, new Uint8Array(0)), isInvalidRequest)
	const oversize = new Uint8Array(5 * 1024 * 1024 + 1)
	oversize.set(vp8lWebP(8, 8))
	await assert.rejects(() => buildSoundSticker(upload, oversize, audio), isInvalidRequest)
	assert.equal(uploads.length, 0, 'no upload is attempted when validation fails')
	await assert.rejects(() => sendSoundSticker(null, '628111@s.whatsapp.net', sticker, audio, upload), (err) =>
		err instanceof KernelError && err.code === 'service/sound-sticker-no-sender'
	)
	// A cap that the explicit seconds and the probed duration
	// (6s) both satisfy passes validation (HB-1041 addendum 4:
	// maxSeconds binds the probed duration too, so the cap
	// here is 6, not 5).
	// HB-1041 addendum 6: seconds:5 on the 6-second audio is
	// below the probed floor and now refused; the in-band
	// claim is 6.
	const built = await buildSoundSticker(upload, sticker, audio, { seconds: 6, maxSeconds: 6 })
	assert.equal(built.audio.seconds, 6)
})
