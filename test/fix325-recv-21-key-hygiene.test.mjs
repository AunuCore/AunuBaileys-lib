// Fix 3.0.25 regression tests — HB-1034 addendum 3:
// message-key identifiers (chat, id, participant) with
// whitespace, control, bidi-override, or lone-surrogate
// characters were accepted verbatim at parse and encode.
// A malformed identifier can never name a real message,
// and a bidi-laden chat string is a display-spoofing
// vector in every downstream surface. Parse now empties
// a malformed chat/id and drops a malformed participant;
// encode refuses the same domain. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ProtoWriter } from '../dist/esm/kernel/session/index.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

const PEER = '628222@s.whatsapp.net'
const BIDI = '‮'

const reactionProto = (keyFields) => {
	const key = new ProtoWriter()
	for (const [field, value] of keyFields) {
		key.stringField(field, value)
	}

	const reaction = new ProtoWriter().bytesField(1, key.finish()).stringField(2, '👍')
	return new ProtoWriter().bytesField(46, reaction.finish()).finish()
}

test('HB-1034 add. 3: a reaction key with a whitespace chat parses with the chat emptied', () => {
	const bytes = reactionProto([
		[1, '628 628222@s.whatsapp.net'],
		[3, 'MSG1']
	])
	// Batch 3.1.1 amendment (fix1744): a key-bearing arm with an
	// incomplete key refuses at parse instead of carrying the
	// emptied ghost key — the malformed chat is never carried.
	assert.throws(() => parseMessageProto(bytes), (error) => error?.code === 'content/unknown-shape')
})

test('HB-1034 add. 3: a reaction key with a bidi id parses with the id emptied', () => {
	const bytes = reactionProto([
		[1, PEER],
		[3, `MS${BIDI}G1`]
	])
	// Batch 3.1.1 amendment (fix1744): incomplete key refuses
	// at parse; the bidi id is never carried.
	assert.throws(() => parseMessageProto(bytes), (error) => error?.code === 'content/unknown-shape')
})

test('HB-1034 add. 3: a malformed participant is dropped, not carried', () => {
	const bytes = reactionProto([
		[1, PEER],
		[3, 'MSG1'],
		[4, '628\t628222@s.whatsapp.net']
	])
	// Batch 3.0.25 amendment (HB-1034 add. 2): a stated but
	// malformed participant answers the empty participant
	// every author gate refuses, instead of dropping into
	// an absent participant the gates wave through — the
	// malformed value itself is still never carried.
	// Batch 3.1.1 amendment (fix1744): that empty participant
	// makes the key incomplete, so the arm now refuses at
	// parse outright.
	assert.throws(() => parseMessageProto(bytes), (error) => error?.code === 'content/unknown-shape')
})

test('HB-1034 add. 3: encode refuses a malformed key chat', () => {
	assert.throws(
		() => buildMessageProto({ reaction: { key: { chat: '628 628222@s.whatsapp.net', id: 'MSG1', fromMe: false }, text: '👍' } }),
		(error) => error?.code === 'content/invalid-message-key'
	)
})

test('HB-1034 add. 3: encode refuses a lone-surrogate key id', () => {
	assert.throws(
		() => buildMessageProto({ reaction: { key: { chat: PEER, id: 'MSG\uD8001', fromMe: false }, text: '👍' } }),
		(error) => error?.code === 'content/invalid-message-key'
	)
})

test('HB-1034 add. 3 control: a clean key round-trips unchanged', () => {
	const bytes = buildMessageProto({ reaction: { key: { chat: PEER, id: 'MSG1', fromMe: false, participant: PEER }, text: '👍' } })
	const parsed = parseMessageProto(bytes)
	assert.deepEqual(parsed.content.reaction.key, { chat: PEER, id: 'MSG1', fromMe: false, participant: PEER })
})
