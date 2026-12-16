// Fix 3.0.25 regression tests — HB-982 addendum 137:
// message-key ids were length-capped on the parse path
// for the top-level key but not where quoted keys and
// embedded keys are built or validated. A 5,000-character
// id could be encoded into a delete/reaction key and
// committed through a quote, far outside the identifier
// domain every other surface enforces. The 1024-character
// cap now binds buildMessageKey, quoted-key validation,
// and the quoted parse ghost rule. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ProtoWriter } from '../dist/esm/kernel/session/index.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

const PEER = '628222@s.whatsapp.net'
const LONG_ID = 'A'.repeat(1025)

test('HB-982 add. 137: encode refuses a delete key id over the cap', () => {
	assert.throws(
		() => buildMessageProto({ delete: { key: { chat: PEER, id: LONG_ID, fromMe: true } } }),
		(error) => error?.code === 'content/invalid-message-key'
	)
})

test('HB-982 add. 137: encode refuses a quoted key id over the cap', () => {
	assert.throws(
		() => buildMessageProto({ extendedText: { text: 'hi', quoted: { key: { chat: PEER, id: LONG_ID, fromMe: false }, content: { text: 'orig' } } } }),
		(error) => error?.code === 'content/invalid-quote-key'
	)
})

test('HB-982 add. 137: a parsed quote with an over-cap id reads as no quote', () => {
	const quotedKey = new ProtoWriter().stringField(1, PEER).stringField(3, LONG_ID).finish()
	const contextInfo = new ProtoWriter()
		.bytesField(1, quotedKey)
		.bytesField(2, new ProtoWriter().stringField(1, 'orig').finish())
		.finish()
	const extended = new ProtoWriter().stringField(1, 'hi').bytesField(17, contextInfo).finish()
	const bytes = new ProtoWriter().bytesField(6, extended).finish()
	const parsed = parseMessageProto(bytes)
	assert.equal(parsed.content.extendedText.text, 'hi')
	assert.equal(parsed.content.extendedText.quoted, undefined)
})

test('HB-982 add. 137 control: an id at the cap still encodes and parses', () => {
	const atCap = 'B'.repeat(1024)
	const bytes = buildMessageProto({ delete: { key: { chat: PEER, id: atCap, fromMe: true } } })
	const parsed = parseMessageProto(bytes)
	assert.equal(parsed.content.delete.key.id, atCap)
})
