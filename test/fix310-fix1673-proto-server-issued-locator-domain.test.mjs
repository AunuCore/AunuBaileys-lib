// fix1673 (HB-878 addendum 33): the proto parse/encode locator
// domain stayed on the plain predicate after fix1508 widened
// the server-issued domain — a wire directPath carrying its
// auth query was dropped at parse and refused at encode, so
// media the downloader accepts could neither surface nor
// relay. Parse and encode now judge the normalised
// server-issued form, and url agreement compares the
// normalised pathname.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

const BARE = '/v/t62.7118-24/12345678_n.enc'
const B64_Q = '/v/t62.7118-24/12345678_n.enc?ccb=11-4&oh=Ab3+/xY9==&oe=65F0A1B2'
const FULL_URL = `https://mmg.whatsapp.net${B64_Q}`
const key32 = new Uint8Array(32).fill(7)
const sha32 = new Uint8Array(32).fill(3)
const enc32 = new Uint8Array(32).fill(4)

const mediaDescriptor = (directPath, url) => ({
	url,
	mimetype: 'image/jpeg',
	fileSha256: sha32,
	fileEncSha256: enc32,
	mediaKey: key32,
	fileLength: 1234,
	directPath,
	mediaKeyTimestamp: 1700000000
})

test('fix1673: the encoder accepts a server-issued directPath beside its url', () => {
	const bytes = buildMessageProto({ image: mediaDescriptor(B64_Q, FULL_URL) })
	assert.ok(bytes.length > 0)
})

test('fix1673: the encoder accepts the full-URL directPath form and relays the normalised locator', () => {
	const bytes = buildMessageProto({ image: mediaDescriptor(FULL_URL, FULL_URL) })
	const parsed = parseMessageProto(bytes)
	assert.equal(parsed.content.image.directPath, B64_Q)
})

// Hand-built wire Message{ imageMessage(3){ url(1), mimetype(2),
// fileSha256(4), mediaKey(8), fileEncSha256(9), directPath(11) } }
const varint = (n) => {
	const out = []
	let v = n
	do {
		let b = v % 128
		v = Math.floor(v / 128)
		if (v > 0) b |= 0x80
		out.push(b)
	} while (v > 0)
	return out
}
const ldField = (field, payload) => [...varint((field << 3) | 2), ...varint(payload.length), ...payload]
const strField = (field, s) => ldField(field, [...new TextEncoder().encode(s)])
const bytesField = (field, b) => ldField(field, [...b])
const wireImage = (directPath, url) => {
	const inner = [
		...strField(1, url),
		...strField(2, 'image/jpeg'),
		...bytesField(4, sha32),
		...bytesField(8, key32),
		...bytesField(9, enc32),
		...strField(11, directPath)
	]
	return new Uint8Array(ldField(3, inner))
}

test('fix1673: parse keeps a query directPath and derives a usable url from it', () => {
	const parsed = parseMessageProto(wireImage(B64_Q, ''))
	assert.equal(parsed.content.image.directPath, B64_Q)
	assert.ok(parsed.content.image.url.endsWith(B64_Q))
})

test('fix1673: parse keeps a query directPath beside its agreeing url', () => {
	const parsed = parseMessageProto(wireImage(B64_Q, FULL_URL))
	assert.equal(parsed.content.image.directPath, B64_Q)
	assert.equal(parsed.content.image.url, FULL_URL)
})

test('fix1673: a bare directPath still parses beside its url', () => {
	const parsed = parseMessageProto(wireImage(BARE, `https://mmg.whatsapp.net${BARE}`))
	assert.equal(parsed.content.image.directPath, BARE)
})
