// fix1270 (HB-729 addendum 51): ptv was stamped from the mere
// presence of field 66, including an empty field 66 that was
// never parsed beside a genuine field 9 video — the relay then
// rewrote the video-note presentation on an unparsed sibling's
// say-so, and an empty field 66 alone produced ghost video
// content.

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

const videoInner = new ProtoWriter()
	.stringField(1, URL_OK).stringField(2, 'video/mp4').bytesField(3, SHA).varintField(4, 100)
	.bytesField(6, KEY).bytesField(11, ENC).stringField(13, DP).finish()

test('fix1270: an empty field 66 beside a parsed field 9 stamps no ptv', () => {
	const both = new ProtoWriter().bytesField(9, videoInner).bytesField(66, new Uint8Array(0)).finish()
	assert.equal(parseMessageProto(both).content.video.ptv, undefined)
	assert.equal(parseMessageProto(relayOutgoing(both).protoBytes).content.video.ptv, undefined)
})

test('fix1270: a valid field 66 beside a parsed field 9 is ignored for ptv', () => {
	const both = new ProtoWriter().bytesField(9, videoInner).bytesField(66, videoInner).finish()
	assert.equal(parseMessageProto(both).content.video.ptv, undefined)
})

test('fix1270: an empty field 66 alone produces no video content', () => {
	const empty66 = new ProtoWriter().bytesField(66, new Uint8Array(0)).finish()
	// No content shape classifies it — the ghost video (empty
	// url, ptv true) is gone; the parse falls through every arm.
	assert.throws(() => parseMessageProto(empty66), (err) => err?.code === 'content/unknown-shape')
	// Beside a genuine text arm the text classifies, not a ghost.
	const withText = new ProtoWriter().stringField(1, 'halo').bytesField(66, new Uint8Array(0)).finish()
	assert.equal(parseMessageProto(withText).content.text, 'halo')
})

test('fix1270 control: a genuine field 66 source still parses as ptv', () => {
	const ptvOnly = new ProtoWriter().bytesField(66, videoInner).finish()
	assert.equal(parseMessageProto(ptvOnly).content.video.ptv, true)
	assert.equal(parseMessageProto(relayOutgoing(ptvOnly).protoBytes).content.video.ptv, true)
	const field9Only = new ProtoWriter().bytesField(9, videoInner).finish()
	assert.equal(parseMessageProto(field9Only).content.video.ptv, undefined)
})
