// fix1361-parse-string-and-total-caps.test.mjs — HB-982
// addendum 173 (batch 3.0.29 item 94): the build side caps
// content strings at 262,144 chars and the whole proto at
// 2,097,152 bytes, but the parse side capped neither — a
// 300,000-char text parsed, committed and upserted whole,
// then every relay refused it content/invalid-text: a
// committed record that could never relay. Parse now
// mirrors the build domain: over-cap conversation/extended
// text is an invalid shape, and a proto past the total cap
// is refused message-too-large. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { ProtoWriter } from '../dist/esm/kernel/session/index.js'
import { MAX_MESSAGE_PROTO_BYTES, buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

const MAX_STRING = 262144

const conversationProto = (text) => new ProtoWriter().stringField(1, text).finish()

const extendedProto = (text) => {
	const inner = new ProtoWriter().stringField(1, text).finish()
	return new ProtoWriter().bytesField(6, inner).finish()
}

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

test('fix1361: a conversation at the cap parses, past the cap is an invalid shape', () => {
	const atCap = parseMessageProto(conversationProto('a'.repeat(MAX_STRING)))
	assert.equal(atCap.content.text.length, MAX_STRING, 'a text exactly at the build cap still parses')
	assert.throws(
		() => parseMessageProto(conversationProto('a'.repeat(MAX_STRING + 1))),
		hasCode('content/unknown-shape'),
		'an over-cap conversation produces no text content'
	)
	assert.throws(
		() => parseMessageProto(conversationProto('a'.repeat(300000))),
		hasCode('content/unknown-shape'),
		'the 300k ghost text of the finding no longer commits'
	)
})

test('fix1361: extended text past the cap is an invalid shape, at the cap parses', () => {
	const atCap = parseMessageProto(extendedProto('b'.repeat(MAX_STRING)))
	assert.equal(atCap.content.extendedText.text.length, MAX_STRING)
	assert.throws(() => parseMessageProto(extendedProto('b'.repeat(300000))), hasCode('content/unknown-shape'))
})

test('fix1361: a proto past the total cap is refused before parsing', () => {
	// Many capped strings sum past the total cap: ten
	// extended-text fields of 250k each build a ~2.5 MB
	// proto whose individual strings are all in-domain.
	const inner = new ProtoWriter().stringField(1, 'c'.repeat(250000)).finish()
	const writer = new ProtoWriter()
	for (let i = 0; i < 10; i++) {
		writer.bytesField(6, inner)
	}

	const big = writer.finish()
	assert.ok(big.byteLength > MAX_MESSAGE_PROTO_BYTES, 'the fixture really is past the total cap')
	assert.throws(() => parseMessageProto(big), hasCode('content/message-too-large'))
})

test('fix1361: ordinary built messages still round-trip', () => {
	const bytes = buildMessageProto({ text: 'halo' })
	assert.equal(parseMessageProto(bytes).content.text, 'halo')
	const long = buildMessageProto({ text: 'd'.repeat(MAX_STRING) })
	assert.equal(parseMessageProto(long).content.text.length, MAX_STRING, 'a built at-cap text parses back')
})
