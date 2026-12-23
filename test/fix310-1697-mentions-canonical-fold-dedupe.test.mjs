// fix310-1697-mentions-canonical-fold-dedupe.test.mjs —
// HB-795 addendum 123 (batch 3.1.0 G3 item 29): the
// mentions dedupe was verbatim, so a hosted twin or a
// device spelling of a listed user encoded a second
// mentionedJid for one identity. The dedupe now folds
// identity spellings and emits the canonical form; the
// cap counts folded entries. Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

const KEY = new Uint8Array(32).fill(7)
const sha256 = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
const concat = (...parts) => {
	const total = parts.reduce((n, p) => n + p.length, 0)
	const buf = new Uint8Array(total)
	let at = 0
	for (const p of parts) {
		buf.set(p, at)
		at += p.length
	}
	return buf
}
const jpegOf = (width, height) => {
	const app0 = new Uint8Array([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00])
	const sof = new Uint8Array(19)
	sof[0] = 0xff
	sof[1] = 0xc0
	sof[2] = 0x00
	sof[3] = 0x11
	sof[4] = 0x08
	sof[5] = (height >> 8) & 0xff
	sof[6] = height & 0xff
	sof[7] = (width >> 8) & 0xff
	sof[8] = width & 0xff
	sof[9] = 0x03
	sof.set([0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01], 10)
	return concat(new Uint8Array([0xff, 0xd8]), app0, sof, new Uint8Array([0xff, 0xd9]))
}
const jpeg = jpegOf(640, 480)
const imageContent = (mentions) => ({
	image: {
		url: 'https://mmg.whatsapp.net/m/abc',
		mimetype: 'image/jpeg',
		mediaKey: KEY,
		directPath: '/m/abc',
		fileSha256: sha256(jpeg),
		fileEncSha256: computeMediaEncSha256(KEY, 'image', jpeg),
		fileLength: jpeg.length,
		mentions
	}
})
const mentionsOf = (mentions) => {
	const parsed = parseMessageProto(buildMessageProto(imageContent(mentions)))
	return parsed.content.image?.mentions ?? []
}

test('fix1697: hosted and device twins fold onto the listed user', () => {
	assert.deepEqual(mentionsOf(['628222@s.whatsapp.net', '628222@s.whatsapp.net']), ['628222@s.whatsapp.net'], 'control: the exact duplicate stays one')
	assert.deepEqual(mentionsOf(['628222@s.whatsapp.net', '628222@hosted']), ['628222@s.whatsapp.net'], 'the hosted twin is the same mention')
	assert.deepEqual(mentionsOf(['628222@s.whatsapp.net', '628222:3@s.whatsapp.net']), ['628222@s.whatsapp.net'], 'the device spelling is the same mention')
	assert.deepEqual(mentionsOf(['628222@hosted']), ['628222@s.whatsapp.net'], 'a lone hosted spelling emits its canonical form')
})

test('fix1697: LID twins fold onto the lid form', () => {
	assert.deepEqual(mentionsOf(['628222@lid', '628222@hosted.lid']), ['628222@lid'])
	assert.deepEqual(mentionsOf(['628222@hosted.lid', '628222:7@lid']), ['628222@lid'])
})

test('fix1697: the mentions cap counts folded entries', () => {
	const unique = Array.from({ length: 256 }, (_, i) => `628${100000 + i}@s.whatsapp.net`)
	const withTwins = [...unique, '628100000@hosted', '628100001:2@s.whatsapp.net']
	assert.equal(mentionsOf(withTwins).length, 256, 'twins past the cap do not spend it')
	assert.throws(
		() => buildMessageProto(imageContent([...unique, '628999999@s.whatsapp.net'])),
		(err) => err && err.code === 'content/invalid-mentions',
		'a genuinely new mention past the cap still refuses'
	)
})
