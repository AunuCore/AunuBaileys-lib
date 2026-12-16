// Fix 3.0.26 regression tests, cluster B6-content item 120
// (HB-982 addendum 152): the stickerPack parse surfaced a
// fileSha256 of any length, so a wire pack carrying a
// 1-byte hash parsed into a shape the encoder then refused
// whole at relay. A wrong-length hash now reads as absent
// and the pack relays.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

const craftPack = (hash) => {
	const sticker = new ProtoWriter().stringField(1, 'a.webp').finish()
	const inner = new ProtoWriter()
		.stringField(1, 'pack1')
		.stringField(2, 'Pack')
		.stringField(3, 'Pub')
		.bytesField(4, sticker)
		.bytesField(6, hash)
	return new ProtoWriter().bytesField(86, inner.finish()).finish()
}

test('HB-982 add.152: a wrong-length wire fileSha256 reads as absent and the pack relays', () => {
	for (const hash of [new Uint8Array([9]), new Uint8Array(31).fill(9), new Uint8Array(33).fill(9)]) {
		const parsed = parseMessageProto(craftPack(hash))
		assert.equal(parsed.content.stickerPack.fileSha256, undefined)
		assert.ok(buildMessageProto(parsed.content).length > 0, 'the pack re-encodes without the bad hash')
	}
})

test('HB-982 add.152: a 32-byte wire fileSha256 is kept', () => {
	const hash = new Uint8Array(32).fill(7)
	const parsed = parseMessageProto(craftPack(hash))
	assert.deepEqual(parsed.content.stickerPack.fileSha256, hash)
})
