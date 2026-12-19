// fix1429 (HB-609 addendum 138): ghost parse shapes
// committed as facts the encoder refuses to relay —
// an album header without expected counts, and pin /
// scheduled-call-edit messages without a complete
// target key (the absent key parsed as the empty
// key). Parse now refuses them structurally, like
// the protocol type 25 arm.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

const parseOutcome = (bytes) => {
	try {
		return { parsed: parseMessageProto(bytes) }
	} catch (err) {
		return { code: err.code }
	}
}

const keyBytes = (chat, id, participant) => {
	const writer = new ProtoWriter()
	if (chat !== undefined) writer.stringField(1, chat)
	if (id !== undefined) writer.stringField(3, id)
	if (participant !== undefined) writer.stringField(4, participant)
	return writer.finish()
}
const GOOD_KEY = () => keyBytes('628222@s.whatsapp.net', 'MSG1')
const pinMsg = (inner) => new ProtoWriter().bytesField(63, inner).finish()
const editMsg = (inner) => new ProtoWriter().bytesField(65, inner).finish()
const albumMsg = (inner) => new ProtoWriter().bytesField(83, inner).finish()

test('fix1429: an album without expected counts is refused, never committed empty', () => {
	assert.equal(parseOutcome(albumMsg(new ProtoWriter().finish())).code, 'content/unknown-shape')
})

test('fix1429: an album with expected counts parses and relays (control)', () => {
	const parsed = parseMessageProto(albumMsg(new ProtoWriter().varintField(2, 2).finish()))
	assert.equal(parsed.content.album.expectedImageCount, 2)
	buildMessageProto(parsed.content)
	const zeroVideo = parseMessageProto(albumMsg(new ProtoWriter().varintField(3, 0).finish()))
	assert.equal(zeroVideo.content.album.expectedVideoCount, 0)
	buildMessageProto(zeroVideo.content)
})

test('fix1429: a pin without a key is refused, never committed naming the empty key', () => {
	assert.equal(parseOutcome(pinMsg(new ProtoWriter().varintField(2, 1).finish())).code, 'content/unknown-shape')
})

test('fix1429: a pin with an incomplete key is refused', () => {
	const noId = new ProtoWriter().bytesField(1, keyBytes('628222@s.whatsapp.net', undefined)).varintField(2, 1).finish()
	assert.equal(parseOutcome(pinMsg(noId)).code, 'content/unknown-shape')
	const noChat = new ProtoWriter().bytesField(1, keyBytes(undefined, 'MSG1')).varintField(2, 1).finish()
	assert.equal(parseOutcome(pinMsg(noChat)).code, 'content/unknown-shape')
	const badParticipant = new ProtoWriter().bytesField(1, keyBytes('628222@s.whatsapp.net', 'MSG1', '120363001@g.us')).varintField(2, 1).finish()
	assert.equal(parseOutcome(pinMsg(badParticipant)).code, 'content/unknown-shape')
})

test('fix1429: a pin with a complete key parses and relays (control)', () => {
	const parsed = parseMessageProto(pinMsg(new ProtoWriter().bytesField(1, GOOD_KEY()).varintField(2, 1).finish()))
	assert.equal(parsed.content.pin.key.chat, '628222@s.whatsapp.net')
	assert.equal(parsed.content.pin.key.id, 'MSG1')
	assert.equal(parsed.content.pin.type, 'pin')
	buildMessageProto(parsed.content)
	const withParticipant = parseMessageProto(
		pinMsg(new ProtoWriter().bytesField(1, keyBytes('120363001@g.us', 'MSG2', '628222@s.whatsapp.net')).varintField(2, 2).finish())
	)
	assert.equal(withParticipant.content.pin.type, 'unpin')
	buildMessageProto(withParticipant.content)
})

test('fix1429: a scheduled call edit without a complete key is refused', () => {
	assert.equal(parseOutcome(editMsg(new ProtoWriter().varintField(2, 1).finish())).code, 'content/unknown-shape')
	const noId = new ProtoWriter().bytesField(1, keyBytes('628222@s.whatsapp.net', undefined)).finish()
	assert.equal(parseOutcome(editMsg(noId)).code, 'content/unknown-shape')
})

test('fix1429: a scheduled call edit with a complete key parses and relays (control)', () => {
	const parsed = parseMessageProto(editMsg(new ProtoWriter().bytesField(1, GOOD_KEY()).varintField(2, 1).finish()))
	assert.equal(parsed.content.scheduledCallEdit.key.id, 'MSG1')
	assert.equal(parsed.content.scheduledCallEdit.editType, 'cancel')
	buildMessageProto(parsed.content)
})
