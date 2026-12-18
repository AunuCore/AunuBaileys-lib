// fix328-fix1266-stickeraudio-zero-parse-classification.test.mjs
// HB-984 add.10: sticker field 26's mere presence
// classified a plain sticker as stickerAudio even when
// the sub-message carried no media fact — the phantom
// audio then failed the relay encode and the lawful
// sticker was lost whole.

import assert from 'node:assert/strict'
import test, { after } from 'node:test'

import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { relayOutgoing } from '../dist/esm/services/content.js'
import { parseMessageProto } from '../dist/esm/services/message-proto.js'

const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const KEY = new Uint8Array(32).fill(7)
const SHA = new Uint8Array(32).fill(9)
const ENC = new Uint8Array(32).fill(11)
const URL_OK = 'https://mmg.whatsapp.net/v/aaa'
const DP = '/v/aaa'

const stickerWire = (audioField) => {
	const w = new ProtoWriter()
		.stringField(1, URL_OK)
		.bytesField(2, SHA)
		.bytesField(3, ENC)
		.bytesField(4, KEY)
		.stringField(5, 'image/webp')
		.stringField(8, DP)
		.varintField(9, 100)
	if (audioField !== undefined) w.bytesField(26, audioField)
	return new ProtoWriter().bytesField(26, w.finish()).finish()
}

const validAudio = () => new ProtoWriter()
	.stringField(1, URL_OK)
	.stringField(2, 'audio/ogg')
	.bytesField(3, SHA)
	.varintField(4, 100)
	.bytesField(7, KEY)
	.bytesField(8, ENC)
	.stringField(9, DP)
	.finish()

test('fix1266: an empty field 26 parses as a plain sticker and relays', () => {
	const wire = stickerWire(new Uint8Array(0))
	assert.deepEqual(Object.keys(parseMessageProto(wire).content), ['sticker'])
	assert.ok(relayOutgoing(wire).protoBytes.length > 0)
})

test('fix1266: a field 26 of unknown proto fields only parses as a plain sticker', () => {
	const wire = stickerWire(new ProtoWriter().varintField(99, 1).finish())
	assert.deepEqual(Object.keys(parseMessageProto(wire).content), ['sticker'])
	assert.ok(relayOutgoing(wire).protoBytes.length > 0)
})

test('fix1266 control: a valid audio core still classifies as stickerAudio', () => {
	const wire = stickerWire(validAudio())
	assert.deepEqual(Object.keys(parseMessageProto(wire).content), ['stickerAudio'])
	assert.ok(relayOutgoing(wire).protoBytes.length > 0)
})

test('fix1266 control: no field 26 stays a plain sticker', () => {
	const wire = stickerWire(undefined)
	assert.deepEqual(Object.keys(parseMessageProto(wire).content), ['sticker'])
	assert.ok(relayOutgoing(wire).protoBytes.length > 0)
})
