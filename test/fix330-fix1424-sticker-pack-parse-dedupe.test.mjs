// fix1424 (HB-953 addendum 9): the stickerPack parse
// capped raw emoji/sticker counts with no dedupe, so
// 65 copies of one emoji — content the encoder builds
// as a single emoji — refused the whole message at
// receive, and duplicates under the cap committed a
// record the relay rewrote. The parse now mirrors the
// encoder's first-wins dedupe before its caps.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import { relayOutgoing } from '../dist/esm/services/content.js'

const stickerBytes = ({ fileName, isAnimated, emojis = [] }) => {
	const writer = new ProtoWriter()
	if (fileName !== undefined) {
		writer.stringField(1, fileName)
	}

	if (isAnimated === true) {
		writer.boolField(2, true)
	}

	for (const emoji of emojis) {
		writer.stringField(3, emoji)
	}

	return writer.finish()
}

const packWire = (stickers) => {
	const inner = new ProtoWriter().stringField(1, 'pack-1').stringField(2, 'Paket').stringField(3, 'Penerbit')
	for (const sticker of stickers) {
		inner.bytesField(4, stickerBytes(sticker))
	}

	return new ProtoWriter().bytesField(86, inner.finish()).finish()
}

const packOf = (wire) => parseMessageProto(wire).content.stickerPack

test('fix1424: 65 copies of one emoji parse as one emoji instead of refusing', () => {
	const wire = packWire([{ fileName: 'a.webp', emojis: Array.from({ length: 65 }, () => '😀') }])
	const parsed = packOf(wire)
	assert.deepEqual(parsed.stickers[0].emojis, ['😀'])
	assert.deepEqual(packOf(relayOutgoing(wire).protoBytes).stickers[0].emojis, ['😀'], 'the deduped record relays as itself')
})

test('fix1424: duplicate stickers dedupe by the encoder key before the cap', () => {
	const wire = packWire([
		{ fileName: 'a.webp', emojis: ['😀'] },
		{ fileName: 'a.webp', emojis: ['😀'] },
		{ emojis: ['🔥'] },
		{ emojis: ['🔥'] }
	])
	const parsed = packOf(wire)
	assert.equal(parsed.stickers.length, 2, 'one named copy and one nameless copy survive')
	assert.equal(parsed.stickers[0].fileName, 'a.webp')
	assert.deepEqual(parsed.stickers[1].emojis, ['🔥'])
})

test('fix1424: 257 identical stickers parse as one instead of refusing', () => {
	const wire = packWire(Array.from({ length: 257 }, () => ({ fileName: 'a.webp', emojis: ['😀'] })))
	assert.equal(packOf(wire).stickers.length, 1)
})

test('fix1424: emoji dedupe is first-wins and order-preserving', () => {
	const wire = packWire([{ fileName: 'a.webp', emojis: ['😀', '🔥', '😀', '🎉', '🔥'] }])
	assert.deepEqual(packOf(wire).stickers[0].emojis, ['😀', '🔥', '🎉'])
})

test('fix1424 control: distinct stickers and emojis parse and relay whole', () => {
	const input = {
		stickerPack: {
			stickerPackId: 'pack-1',
			name: 'Paket',
			publisher: 'Penerbit',
			stickers: [
				{ fileName: 'a.webp', emojis: ['😀', '🔥'] },
				{ fileName: 'b.webp', isAnimated: true, emojis: ['🎉'] }
			]
		}
	}
	const parsed = packOf(buildMessageProto(input))
	assert.equal(parsed.stickers.length, 2)
	assert.deepEqual(parsed.stickers[0].emojis, ['😀', '🔥'])
	assert.equal(parsed.stickers[1].isAnimated, true)
})
