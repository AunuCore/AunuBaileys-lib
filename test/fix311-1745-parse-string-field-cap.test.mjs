// fix311-1745 — HB-982 addendum 202: the encoder's per-field
// string cap (262.144) bound only conversation/extended text at
// parse; a 300.000-char reaction text or invite caption parsed,
// committed, and refused every relay. The cap now binds every
// parse string: required fields refuse as ghost shapes,
// optional fields degrade to absent. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { ProtoWriter } from '../dist/esm/kernel/session/index.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

const MAX = 262144
const CHAT = '628111@s.whatsapp.net'
const keyBytes = new ProtoWriter().stringField(1, CHAT).stringField(3, 'MSG1').finish()
const wrap = (field, inner) => new ProtoWriter().bytesField(field, inner).finish()
const unknownShape = (err) => err instanceof KernelError && err.code === 'content/unknown-shape'

test('fix1745: an over-cap required string refuses; at-cap parses', () => {
	const over = wrap(46, new ProtoWriter().bytesField(1, keyBytes).stringField(2, 'a'.repeat(MAX + 1)).finish())
	assert.throws(() => parseMessageProto(over), unknownShape)
	const atCap = wrap(46, new ProtoWriter().bytesField(1, keyBytes).stringField(2, 'a'.repeat(MAX)).finish())
	assert.equal(parseMessageProto(atCap).content.reaction.text.length, MAX)
})

test('fix1745: an over-cap optional string degrades to absent and the record relays', () => {
	const inner = new ProtoWriter()
		.stringField(1, '120363000000000000@g.us')
		.stringField(2, 'CODE1')
		.stringField(6, 'c'.repeat(300000))
		.finish()
	const parsed = parseMessageProto(wrap(28, inner))
	assert.equal(parsed.content.groupInvite.caption, undefined, 'the over-cap caption reads as absent')
	const relayed = buildMessageProto(parsed.content)
	assert.equal(parseMessageProto(relayed).content.groupInvite.inviteCode, 'CODE1', 'the parsed record relays')
})

test('fix1745: an over-cap contact field refuses as a ghost card', () => {
	const inner = new ProtoWriter().stringField(1, 'A').stringField(16, 'v'.repeat(300000)).finish()
	assert.throws(() => parseMessageProto(wrap(4, inner)), unknownShape)
})
