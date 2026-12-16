// Fix 3.0.26 regression tests, cluster B6-content item 119
// (HB-1018 addendum 110): stickerPack sticker fileNames
// took a bare string verdict (a traversal name a host may
// store by rode verbatim) and the pack caption/description
// took no media-text domain (control bytes and unbounded
// text encoded whole). Encode now judges the document
// plain-name domain and the media-text domain; parse
// normalises wire values into the same domains so the
// pack still relays.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

const PACK = { stickerPackId: 'pack1', name: 'Pack', publisher: 'Pub', stickers: [{ fileName: 'a.webp', emojis: ['😀'] }] }

const craftPack = (mutate) => {
	const sticker = new ProtoWriter().stringField(1, '../evil.webp').finish()
	const inner = new ProtoWriter().stringField(1, 'pack1').stringField(2, 'Pack').stringField(3, 'Pub').bytesField(4, sticker)
	mutate(inner)
	return new ProtoWriter().bytesField(86, inner.finish()).finish()
}

test('HB-1018 add.110: encode refuses traversal fileNames and out-of-domain text', () => {
	assert.throws(
		() => buildMessageProto({ stickerPack: { ...PACK, stickers: [{ fileName: '../evil.webp' }] } }),
		(error) => error.code === 'content/invalid-file-name'
	)
	assert.throws(
		() => buildMessageProto({ stickerPack: { ...PACK, caption: 'bad\u001b[31m' } }),
		(error) => error.code === 'content/invalid-string'
	)
	assert.throws(
		() => buildMessageProto({ stickerPack: { ...PACK, packDescription: 'x'.repeat(70_000) } }),
		(error) => error.code === 'content/invalid-string'
	)
})

test('HB-1018 add.110: a wire traversal fileName normalises and the pack relays', () => {
	const parsed = parseMessageProto(craftPack(() => {}))
	assert.equal(parsed.content.stickerPack.stickers[0].fileName, 'evil.webp')
	assert.ok(buildMessageProto(parsed.content).length > 0, 'the normalised pack re-encodes')
})

test('HB-1018 add.110: wire text outside the media-text domain reads as absent', () => {
	const parsed = parseMessageProto(
		craftPack((inner) => {
			inner.stringField(10, 'bad\u001b[31m')
			inner.stringField(12, 'fine description')
		})
	)
	assert.equal(parsed.content.stickerPack.caption, undefined)
	assert.equal(parsed.content.stickerPack.packDescription, 'fine description')
	assert.ok(buildMessageProto(parsed.content).length > 0)
})

test('HB-1018 add.110: in-domain pack facts round-trip untouched', () => {
	const parsed = parseMessageProto(buildMessageProto({ stickerPack: { ...PACK, caption: 'hello', packDescription: 'a pack' } }))
	assert.equal(parsed.content.stickerPack.caption, 'hello')
	assert.equal(parsed.content.stickerPack.packDescription, 'a pack')
	assert.equal(parsed.content.stickerPack.stickers[0].fileName, 'a.webp')
})
