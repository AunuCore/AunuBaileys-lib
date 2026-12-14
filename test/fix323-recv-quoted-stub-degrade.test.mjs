// HB-609 addendum 77 regression tests: a wire-broken quoted stub or
// member label inside ContextInfo used to fail the parse of the
// WHOLE message — the parent message was decrypted and core-acked,
// then dropped without commit or receipt because its optional
// preview was unreadable (truncated stub bytes, a stub shape from
// a newer client, truncated label bytes). The stub and the label
// are previews: they degrade to absent, and the parent commits.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

const CHAT = '628111@s.whatsapp.net'
const SENDER = '628222@s.whatsapp.net'

const contextWith = (stubBytes, memberLabelBytes) => {
	const writer = new ProtoWriter().stringField(1, 'QMSG1').stringField(2, SENDER)
	if (stubBytes !== undefined) {
		writer.bytesField(3, stubBytes)
	}

	writer.stringField(4, CHAT)
	if (memberLabelBytes !== undefined) {
		writer.bytesField(62, memberLabelBytes)
	}

	return writer.finish()
}

const extendedWithContext = (contextBytes) =>
	new ProtoWriter()
		.bytesField(6, new ProtoWriter().stringField(1, 'halo induk').bytesField(17, contextBytes).finish())
		.finish()

test('HB-609 add.77: a truncated quoted stub degrades to no stub and the parent parses', () => {
	const stub = buildMessageProto({ text: 'pesan asal' })
	const truncated = stub.slice(0, stub.length - 2)
	const parsed = parseMessageProto(extendedWithContext(contextWith(truncated)))
	assert.equal(parsed.content.extendedText.text, 'halo induk')
	assert.equal(parsed.content.extendedText.quoted.id, 'QMSG1')
	assert.equal(parsed.content.extendedText.quoted.stub, undefined)
})

test('HB-609 add.77: an unknown-shape quoted stub degrades the same way', () => {
	const unknownStub = new ProtoWriter().varintField(999, 7).finish()
	const parsed = parseMessageProto(extendedWithContext(contextWith(unknownStub)))
	assert.equal(parsed.content.extendedText.text, 'halo induk')
	assert.equal(parsed.content.extendedText.quoted.stub, undefined)
})

test('HB-609 add.77: truncated member-label bytes degrade to no label and the parent parses', () => {
	const label = new ProtoWriter().stringField(1, 'TAGLABEL').finish()
	const truncated = label.slice(0, label.length - 3)
	const parsed = parseMessageProto(extendedWithContext(contextWith(undefined, truncated)))
	assert.equal(parsed.content.extendedText.text, 'halo induk')
	assert.equal(parsed.content.extendedText.memberLabel, undefined)
})

test('HB-609 add.77 control: a sound stub and label still parse whole', () => {
	const stub = buildMessageProto({ text: 'pesan asal' })
	const label = new ProtoWriter().stringField(1, 'TAGLABEL').varintField(2, 1765000000).finish()
	const parsed = parseMessageProto(extendedWithContext(contextWith(stub, label)))
	assert.equal(parsed.content.extendedText.quoted.stub.text, 'pesan asal')
	assert.equal(parsed.content.extendedText.memberLabel.label, 'TAGLABEL')
	assert.equal(parsed.content.extendedText.memberLabel.labelTimestamp, 1765000000)
})
