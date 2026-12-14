// HB-953 addendum 5 regression tests: parse-side ContextInfo
// accepted ghost addresses the encoder refuses — group/foreign
// mentions committed as facts (duplicates spending the mentions
// cap), and a quoted chat/sender outside the digit address
// domains committed as a quote reference to a conversation that
// does not exist. The parse side now mirrors the encoder binding
// (optMentions / validateQuoted): ghost mentions drop, duplicates
// key once, and a ghost quoted key drops whole.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { parseMessageProto } from '../dist/esm/services/message-proto.js'

const CHAT = '628111@s.whatsapp.net'
const SENDER = '628222@s.whatsapp.net'
const GROUP = '120363091111111111@g.us'

const extendedWithContext = (contextBytes) =>
	new ProtoWriter()
		.bytesField(6, new ProtoWriter().stringField(1, 'halo').bytesField(17, contextBytes).finish())
		.finish()

const contextWithMentions = (mentions) => {
	const writer = new ProtoWriter()
	for (const mention of mentions) {
		writer.stringField(15, mention)
	}

	return writer.finish()
}

const contextWithQuoted = (chat, sender) =>
	new ProtoWriter().stringField(1, 'QMSG1').stringField(2, sender).stringField(4, chat).finish()

test('HB-953 add.5: group and foreign-domain mentions drop at parse, digit users stand', () => {
	const parsed = parseMessageProto(
		extendedWithContext(contextWithMentions([SENDER, GROUP, '628333@newsletter', 'abc@s.whatsapp.net', '628444@lid']))
	)
	assert.deepEqual(parsed.content.extendedText.mentions, [SENDER, '628444@lid'])
})

test('HB-953 add.5: a repeated mention keys once and does not spend the cap twice', () => {
	const mentions = []
	for (let i = 0; i < 300; i++) {
		mentions.push(SENDER)
	}

	mentions.push('628555@s.whatsapp.net')
	const parsed = parseMessageProto(extendedWithContext(contextWithMentions(mentions)))
	assert.deepEqual(parsed.content.extendedText.mentions, [SENDER, '628555@s.whatsapp.net'])
})

test('HB-953 add.5: a quoted reference to a ghost chat drops whole', () => {
	const parsed = parseMessageProto(extendedWithContext(contextWithQuoted('bukan-chat@asing.example', SENDER)))
	assert.equal(parsed.content.extendedText.quoted, undefined)
})

test('HB-953 add.5: a quoted sender that is not a digit user drops whole', () => {
	const parsed = parseMessageProto(extendedWithContext(contextWithQuoted(CHAT, GROUP)))
	assert.equal(parsed.content.extendedText.quoted, undefined)
	const parsedForeign = parseMessageProto(extendedWithContext(contextWithQuoted(CHAT, 'pengirim@asing.example')))
	assert.equal(parsedForeign.content.extendedText.quoted, undefined)
})

test('HB-953 add.5 control: a sound quoted key and mentions parse whole', () => {
	const context = new ProtoWriter()
		.stringField(1, 'QMSG1')
		.stringField(2, SENDER)
		.stringField(4, GROUP)
		.stringField(15, SENDER)
		.finish()
	const parsed = parseMessageProto(extendedWithContext(context))
	assert.equal(parsed.content.extendedText.quoted.chat, GROUP)
	assert.equal(parsed.content.extendedText.quoted.sender, SENDER)
	assert.deepEqual(parsed.content.extendedText.mentions, [SENDER])
})
