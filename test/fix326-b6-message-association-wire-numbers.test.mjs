// Fix 3.0.26 regression tests, cluster B6-content item 67
// (HB-1049 addendum 3): the message-association wire
// numbers were unrecorded, so buildMessageProto validated
// an association and then refused it as wire-unrecorded.
// The recorded numbers (MessageContextInfo field 10;
// MessageAssociation fields 1/2/3; ContextInfo field 59
// paired-media; VideoMessage field 29 offset) now encode,
// parse and relay (spec/content-catalog.md carries the
// golden vectors).

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildOutgoing, relayOutgoing } from '../dist/esm/services/content.js'
import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import {
	MESSAGE_ASSOCIATION_TYPES,
	PAIRED_MEDIA_MOTION_PHOTO_CHILD,
	PAIRED_MEDIA_MOTION_PHOTO_PARENT,
	buildMessageProto,
	parseMessageProto,
	validateMessageAssociation
} from '../dist/esm/services/message-proto.js'

const PARENT = { chat: '628222@s.whatsapp.net', fromMe: true, id: 'PARENT1' }
const ASSOCIATION_HEX =
	'0a04736174759a022a5228080c12220a1536323832323240732e77686174736170702e6e657410011a07504152454e54311802'
const MEDIA = {
	url: 'https://mmg.whatsapp.net/v/t62.7118-24/abc',
	fileSha256: new Uint8Array(32).fill(1),
	mediaKey: new Uint8Array(32).fill(2)
}

test('HB-1049 add.3: the association encodes at the recorded field numbers (golden vector)', () => {
	const bytes = buildMessageProto({ text: 'satu' }, { association: { type: 'MOTION_PHOTO', parent: PARENT, messageIndex: 2 } })
	assert.equal(Buffer.from(bytes).toString('hex'), ASSOCIATION_HEX)
	assert.deepEqual(parseMessageProto(bytes).association, {
		associationType: 12,
		parentMessageKey: PARENT,
		messageIndex: 2
	})
})

test('HB-1049 add.3: the association survives relay, and a caller association wins', () => {
	const built = buildOutgoing({ text: 'satu' }, { association: { type: 12, parent: PARENT, messageIndex: 2 } })
	const relayed = relayOutgoing(built.protoBytes)
	assert.deepEqual(parseMessageProto(relayed.protoBytes).association, {
		associationType: 12,
		parentMessageKey: PARENT,
		messageIndex: 2
	})

	const replaced = relayOutgoing(built.protoBytes, { association: { type: 'POLL_ADD_OPTION', parent: PARENT } })
	assert.equal(parseMessageProto(replaced.protoBytes).association.associationType, 20)
})

test('HB-1049 add.3: the recorded type table names the paired-media type 24', () => {
	assert.equal(MESSAGE_ASSOCIATION_TYPES.ORIGINAL_IMAGE_DUAL_UPLOAD, 24)
	assert.equal(validateMessageAssociation({ type: 'ORIGINAL_IMAGE_DUAL_UPLOAD', parent: PARENT }).associationType, 24)
	assert.equal(validateMessageAssociation({ type: 'MOTION_PHOTO', parent: PARENT, messageIndex: 0 }).messageIndex, 0)
})

test('HB-1049 add.3: the motion-photo pair marks parent and child at ContextInfo field 59', () => {
	assert.equal(PAIRED_MEDIA_MOTION_PHOTO_PARENT, 5)
	assert.equal(PAIRED_MEDIA_MOTION_PHOTO_CHILD, 6)

	const image = parseMessageProto(buildMessageProto({ image: { ...MEDIA, mimetype: 'image/jpeg', pairedMediaType: 5 } }))
	assert.equal(image.content.image.pairedMediaType, 5)

	const video = parseMessageProto(
		buildMessageProto({ video: { ...MEDIA, mimetype: 'video/mp4', pairedMediaType: 6, motionPhotoPresentationOffsetMs: 1200 } })
	)
	assert.equal(video.content.video.pairedMediaType, 6)
	assert.equal(video.content.video.motionPhotoPresentationOffsetMs, 1200)

	assert.throws(
		() => buildMessageProto({ image: { ...MEDIA, mimetype: 'image/jpeg', pairedMediaType: 7 } }),
		(error) => error.code === 'content/invalid-paired-media'
	)
	assert.throws(
		() => buildMessageProto({ video: { ...MEDIA, mimetype: 'video/mp4', motionPhotoPresentationOffsetMs: 3_600_001 } }),
		(error) => error.code === 'content/invalid-association'
	)
})

test('HB-1049 add.3: out-of-domain wire facets read as absent, never as refusals', () => {
	// Paired-media value 9 on the wire: not a recorded pair value.
	const context = new ProtoWriter().varintField(59, 9).finish()
	const imageInner = new ProtoWriter()
		.stringField(1, MEDIA.url)
		.stringField(2, 'image/jpeg')
		.bytesField(4, MEDIA.fileSha256)
		.bytesField(8, MEDIA.mediaKey)
		.bytesField(17, context)
		.finish()
	const imageParsed = parseMessageProto(new ProtoWriter().bytesField(3, imageInner).finish())
	assert.equal(imageParsed.content.image.pairedMediaType, undefined)

	// Offset past the cap on the wire.
	const videoInner = new ProtoWriter()
		.stringField(1, MEDIA.url)
		.stringField(2, 'video/mp4')
		.bytesField(3, MEDIA.fileSha256)
		.bytesField(6, MEDIA.mediaKey)
		.varintField(29, 3_600_001)
		.finish()
	const videoParsed = parseMessageProto(new ProtoWriter().bytesField(9, videoInner).finish())
	assert.equal(videoParsed.content.video.motionPhotoPresentationOffsetMs, undefined)

	// An association naming a ghost parent chat reads as absent.
	const ghostKey = new ProtoWriter().stringField(1, 'abc@evil.example').stringField(3, 'P1').finish()
	const ghostAssociation = new ProtoWriter().varintField(1, 12).bytesField(2, ghostKey).finish()
	const ghostContext = new ProtoWriter().bytesField(10, ghostAssociation).finish()
	const ghostBytes = new ProtoWriter().stringField(1, 'satu').bytesField(35, ghostContext).finish()
	assert.equal(parseMessageProto(ghostBytes).association, undefined)
})
