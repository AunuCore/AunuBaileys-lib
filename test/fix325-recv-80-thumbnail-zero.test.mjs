// Fix 3.0.25 regression tests — HB-982 addenda 130/139:
// a 0-byte wire jpegThumbnail was read as a present
// preview. The encoder refuses empty preview bytes, so
// relaying such a message failed the whole media over a
// preview that carries nothing. A 0-byte thumbnail now
// reads as absent on both the media core and the
// extended-text preview, and the message relays.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ProtoWriter } from '../dist/esm/kernel/session/index.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

const imageProto = (thumbnail) => {
	const image = new ProtoWriter()
		.stringField(1, 'https://mmg.whatsapp.net/v/t62.7118-24/test.enc')
		.stringField(2, 'image/jpeg')
		.bytesField(4, new Uint8Array(32).fill(1))
		.varintField(5, 1234)
		.bytesField(8, new Uint8Array(32).fill(2))
		.bytesField(9, new Uint8Array(32).fill(3))
		.stringField(11, '/v/t62.7118-24/test.enc')
	if (thumbnail !== undefined) {
		image.bytesField(16, thumbnail)
	}

	return new ProtoWriter().bytesField(3, image.finish()).finish()
}

test('HB-982 add. 130: a 0-byte image thumbnail reads as absent and the image relays', () => {
	const parsed = parseMessageProto(imageProto(new Uint8Array(0)))
	assert.equal(parsed.content.image.jpegThumbnail, undefined)
	assert.doesNotThrow(() => buildMessageProto(parsed.content))
})

test('HB-982 add. 130 control: a real image thumbnail still surfaces', () => {
	const parsed = parseMessageProto(imageProto(new Uint8Array([0xff, 0xd8, 0xff])))
	assert.deepEqual([...parsed.content.image.jpegThumbnail], [0xff, 0xd8, 0xff])
})

test('HB-982 add. 139: a 0-byte extended-text preview thumbnail reads as absent', () => {
	const extended = new ProtoWriter().stringField(1, 'see this').bytesField(16, new Uint8Array(0)).finish()
	const bytes = new ProtoWriter().bytesField(6, extended).finish()
	const parsed = parseMessageProto(bytes)
	assert.equal(parsed.content.extendedText.jpegThumbnail, undefined)
	assert.doesNotThrow(() => buildMessageProto(parsed.content))
})

test('HB-982 add. 139 control: a real preview thumbnail still surfaces', () => {
	const extended = new ProtoWriter().stringField(1, 'see this').bytesField(16, new Uint8Array([1, 2, 3])).finish()
	const bytes = new ProtoWriter().bytesField(6, extended).finish()
	const parsed = parseMessageProto(bytes)
	assert.deepEqual([...parsed.content.extendedText.jpegThumbnail], [1, 2, 3])
})
