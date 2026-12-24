// Fix 3.0.21 regression tests — HB-982 addendum 100: a wire image
// carrying a jpeg thumbnail over the 256 KiB encode cap parsed whole,
// then relay/forward failed 'content/invalid-bytes' on the preview
// alone — legitimate media refused by a local encode bound (invariant
// D generate<->relay parity). Decode now drops an over-cap thumbnail
// as absent, the same out-of-domain discipline fDimension/fUint32
// apply, so the media itself relays.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import { relayOutgoing } from '../dist/esm/services/content.js'

const OVER_CAP = 307_200
const AT_CAP = 256 * 1024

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
const cat = (...parts) => Buffer.concat(parts)

// Fixture amendment (fix2122): re-encoding now requires the
// thumbnail to prove a readable JPEG frame, so the wire
// thumbnail carries a real SOI + SOF0 frame padded out to
// the requested length instead of uniform filler (the
// over-cap case still drops on length alone at parse).
const jpegThumbnailOfLength = (thumbnailBytes) => {
	const thumbnail = new Uint8Array(thumbnailBytes).fill(0xff)
	thumbnail.set([
		0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x10, 0x00, 0x10, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9
	])
	return thumbnail
}

const imageProto = (thumbnailBytes) =>
	cat(
		fBytes(
			3,
			cat(
				fStr(1, 'https://mmg.whatsapp.net/v/t62.7118-24/thumb-parity'),
				fStr(2, 'image/jpeg'),
				fBytes(4, new Uint8Array(32).fill(7)),
				fVar(5, 12345),
				fBytes(8, new Uint8Array(32).fill(9)),
				fBytes(9, new Uint8Array(32).fill(11)),
				fStr(11, '/v/t62.7118-24/thumb-parity'),
				fBytes(16, jpegThumbnailOfLength(thumbnailBytes))
			)
		)
	)

const extendedTextProto = (thumbnailBytes) =>
	cat(fBytes(6, cat(fStr(1, 'halo'), fBytes(16, new Uint8Array(thumbnailBytes).fill(0xfe)))))

test('HB-982 add. 100: an over-cap wire thumbnail is dropped at parse, the image survives', () => {
	const parsed = parseMessageProto(imageProto(OVER_CAP))
	assert.equal(parsed.content.image.url, 'https://mmg.whatsapp.net/v/t62.7118-24/thumb-parity')
	assert.ok(parsed.content.image.jpegThumbnail === undefined, 'over-cap thumbnail reads as absent')
})

test('HB-982 add. 100: parsed media with an over-cap thumbnail relays instead of failing invalid-bytes', () => {
	const relayed = relayOutgoing(imageProto(OVER_CAP))
	assert.ok(relayed.protoBytes.length > 0, 'relay produces bytes')
	const reparsed = parseMessageProto(relayed.protoBytes)
	assert.equal(reparsed.content.image.url, 'https://mmg.whatsapp.net/v/t62.7118-24/thumb-parity')
})

test('HB-982 add. 100: the extended-text thumbnail site takes the same decode bound', () => {
	const parsed = parseMessageProto(extendedTextProto(OVER_CAP))
	assert.equal(parsed.content.extendedText.text, 'halo')
	assert.ok(parsed.content.extendedText.jpegThumbnail === undefined, 'over-cap extended-text thumbnail reads as absent')
})

test('HB-982 add. 100 control: a thumbnail at the cap still parses and re-encodes', () => {
	const parsed = parseMessageProto(imageProto(AT_CAP))
	assert.equal(parsed.content.image.jpegThumbnail.length, AT_CAP)
	const rebuilt = buildMessageProto(parsed.content)
	const reparsed = parseMessageProto(rebuilt)
	assert.equal(reparsed.content.image.jpegThumbnail.length, AT_CAP)
})
