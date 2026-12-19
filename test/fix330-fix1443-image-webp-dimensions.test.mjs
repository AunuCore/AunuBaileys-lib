// fix1443 (HB-1073 addendum 23): the image builders
// discarded the mediaBytes snapshot, so a WebP image
// stamped caller dimensions its own bytes refuted and
// stamped none while the bytes proved the canvas. The
// proven WebP canvas now judges image dimensions like
// the sticker canvas does, in both the full and the
// quoted-preview builders.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

const SHA = new Uint8Array(32).fill(0x11)
const ENC_SHA = new Uint8Array(32).fill(0x22)
const KEY = new Uint8Array(32).fill(0x33)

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

// A proven 256x128 canvas.
const WEBP = webpOf([vp8l(256, 128)])

const trueClaims = (mediaBytes) =>
	mediaBytes instanceof Uint8Array && mediaBytes.length > 0
		? {
				fileSha256: new Uint8Array(createHash('sha256').update(mediaBytes).digest()),
				fileEncSha256: computeMediaEncSha256(KEY, 'image', mediaBytes),
				fileLength: mediaBytes.length
			}
		: {}

const imageContent = (extra = {}) => ({
	image: {
		url: 'https://mmg.whatsapp.net/m/abc',
		mimetype: 'image/webp',
		fileSha256: SHA,
		fileEncSha256: ENC_SHA,
		mediaKey: KEY,
		fileLength: 12345,
		directPath: '/m/abc',
		...trueClaims(extra.mediaBytes),
		...extra
	}
})

const hasCode = (code) => (err) => err && err.code === code
const imageOf = (content) => parseMessageProto(buildMessageProto(content)).content.image

test('fix1443: absent dimensions stamp the proven WebP canvas', () => {
	const parsed = imageOf(imageContent({ mediaBytes: WEBP }))
	assert.equal(parsed.width, 256)
	assert.equal(parsed.height, 128)
})

test('fix1443: a stated dimension the canvas refutes refuses structured', () => {
	assert.throws(() => buildMessageProto(imageContent({ mediaBytes: WEBP, width: 50, height: 50 })), hasCode('content/invalid-number'))
	assert.throws(() => buildMessageProto(imageContent({ mediaBytes: WEBP, height: 999 })), hasCode('content/invalid-number'))
})

test('fix1443: a confirmed dimension stands and the absent one fills', () => {
	const parsed = imageOf(imageContent({ mediaBytes: WEBP, width: 256 }))
	assert.equal(parsed.width, 256)
	assert.equal(parsed.height, 128)
})

test('fix1443: the quoted-preview builder takes the same canvas judgement', () => {
	const quoting = (stub) => ({
		extendedText: {
			text: 'kutip',
			quoted: { id: 'QMSG1', chat: '628111@s.whatsapp.net', sender: '628222@s.whatsapp.net', stub }
		}
	})
	assert.throws(
		() => buildMessageProto(quoting({ image: { mimetype: 'image/webp', mediaBytes: WEBP, width: 50 } })),
		hasCode('content/invalid-number')
	)
	const parsed = parseMessageProto(buildMessageProto(quoting({ image: { mimetype: 'image/webp', mediaBytes: WEBP } })))
	assert.equal(parsed.content.extendedText.quoted.stub.image.width, 256)
	assert.equal(parsed.content.extendedText.quoted.stub.image.height, 128)
})

test('fix1443 control: bytes proving no canvas leave stated dimensions standing', () => {
	const parsed = imageOf(imageContent({ mediaBytes: new Uint8Array([1, 2, 3]), width: 320, height: 240 }))
	assert.equal(parsed.width, 320)
	assert.equal(parsed.height, 240)
	const bare = imageOf(imageContent({ width: 320, height: 240 }))
	assert.equal(bare.width, 320)
	assert.equal(bare.height, 240)
	const unstated = imageOf(imageContent())
	assert.equal(unstated.width, undefined, 'no bytes and no claim: the pre-fix shape')
	assert.equal(unstated.height, undefined)
})
