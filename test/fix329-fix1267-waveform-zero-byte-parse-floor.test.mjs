// fix1267 (HB-982 addendum 166): a 0-byte waveform parsed as a
// present empty byte string and then failed the relay encode
// (content/invalid-bytes), losing a lawful audio message over an
// uninformative field. The parse floor reads it as absent, the
// thumbnail discipline, at both the audio and stickerAudio sites.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { parseMessageProto } from '../dist/esm/services/message-proto.js'
import { relayOutgoing } from '../dist/esm/services/content.js'

const KEY = new Uint8Array(32).fill(7)
const SHA = new Uint8Array(32).fill(9)
const ENC = new Uint8Array(32).fill(11)
const URL_OK = 'https://mmg.whatsapp.net/v/aaa'
const DP = '/v/aaa'

const audioProto = (waveform) => {
	const w = new ProtoWriter()
		.stringField(1, URL_OK).stringField(2, 'audio/ogg').bytesField(3, SHA).varintField(4, 100)
		.bytesField(7, KEY).bytesField(8, ENC).stringField(9, DP)
	if (waveform !== undefined) w.bytesField(19, waveform)
	return new ProtoWriter().bytesField(8, w.finish()).finish()
}

const stickerAudioProto = (waveform) => {
	const audio = new ProtoWriter()
		.stringField(1, URL_OK).stringField(2, 'audio/ogg').bytesField(3, SHA).varintField(4, 100)
		.bytesField(7, KEY).bytesField(8, ENC).stringField(9, DP)
	if (waveform !== undefined) audio.bytesField(19, waveform)
	const sticker = new ProtoWriter()
		.stringField(1, URL_OK).bytesField(2, SHA).bytesField(3, ENC).bytesField(4, KEY)
		.stringField(5, 'image/webp').stringField(8, DP).varintField(9, 100)
		.bytesField(26, audio.finish())
	return new ProtoWriter().bytesField(26, sticker.finish()).finish()
}

test('fix1267: a 0-byte audio waveform reads as absent and the message relays', () => {
	const parsed = parseMessageProto(audioProto(new Uint8Array(0)))
	assert.equal(parsed.content.audio.waveform, undefined)
	assert.ok(relayOutgoing(audioProto(new Uint8Array(0))).protoBytes.length > 0)
})

test('fix1267: a 0-byte stickerAudio waveform reads as absent and the message relays', () => {
	const parsed = parseMessageProto(stickerAudioProto(new Uint8Array(0)))
	assert.equal(parsed.content.stickerAudio.audio.waveform, undefined)
	assert.ok(relayOutgoing(stickerAudioProto(new Uint8Array(0))).protoBytes.length > 0)
})

test('fix1267 control: a real waveform still parses and relays', () => {
	const waveform = new Uint8Array([10, 20, 30, 40])
	assert.deepEqual([...parseMessageProto(audioProto(waveform)).content.audio.waveform], [10, 20, 30, 40])
	assert.deepEqual([...parseMessageProto(stickerAudioProto(waveform)).content.stickerAudio.audio.waveform], [10, 20, 30, 40])
	assert.ok(relayOutgoing(audioProto(waveform)).protoBytes.length > 0)
})
