// Fix 3.0.26 regression tests, cluster B6-content item 121
// (HB-974 addendum 64): the stickerPack fileLength took the
// bare count domain — 0 and 2^40 encoded as blob sizes no
// downloader can fetch, and the parse surfaced them into a
// shape the relay then carried. The pack fileLength now
// takes the media core's 1..1GiB domain on both sides.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

const PACK = { stickerPackId: 'pack1', name: 'Pack', publisher: 'Pub', stickers: [{ fileName: 'a.webp' }] }

const craftPack = (fileLength) => {
	const sticker = new ProtoWriter().stringField(1, 'a.webp').finish()
	const inner = new ProtoWriter()
		.stringField(1, 'pack1')
		.stringField(2, 'Pack')
		.stringField(3, 'Pub')
		.bytesField(4, sticker)
		.varintField(5, BigInt(fileLength))
	return new ProtoWriter().bytesField(86, inner.finish()).finish()
}

test('HB-974 add.64: encode refuses fileLength outside 1..1GiB', () => {
	for (const fileLength of [0, 2 ** 40]) {
		assert.throws(
			() => buildMessageProto({ stickerPack: { ...PACK, fileLength } }),
			(error) => error.code === 'content/invalid-number'
		)
	}
})

test('HB-974 add.64: an out-of-domain wire fileLength reads as absent and the pack relays', () => {
	for (const fileLength of [0, 2 ** 40]) {
		const parsed = parseMessageProto(craftPack(fileLength))
		assert.equal(parsed.content.stickerPack.fileLength, undefined)
		assert.ok(buildMessageProto(parsed.content).length > 0)
	}
})

test('HB-974 add.64: an in-domain fileLength round-trips', () => {
	assert.equal(parseMessageProto(buildMessageProto({ stickerPack: { ...PACK, fileLength: 12345 } })).content.stickerPack.fileLength, 12345)
	assert.equal(parseMessageProto(craftPack(1024 * 1024 * 1024)).content.stickerPack.fileLength, 1024 * 1024 * 1024)
})
