// fix323-send-timestamp-ceiling.test.mjs — HB-974 addendum 43
// regression.
//
// Send-side timestamps had no epoch ceiling: a status view
// stamped t=9007199254740991 and reaction/pin/poll-vote
// senderTimestampMs values past the wire epoch domain (2100)
// departed verbatim, values no conformant peer can read back.
// Every send-side epoch stamp now refuses past
// 4102444800 seconds / 4102444800000 milliseconds, the bound
// the receive side enforces. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildOutgoing } from '../dist/esm/services/content.js'
import { parseMessageProto } from '../dist/esm/services/message-proto.js'
import { buildStickerReaction } from '../dist/esm/services/relay-extras.js'
import { buildStatusViewReceiptNode } from '../dist/esm/services/status-interactions.js'

const MAX_SECONDS = 4_102_444_800
const MAX_MS = 4_102_444_800_000
const KEY = { chat: '628111@s.whatsapp.net', id: 'M1' }

const expectCode = async (promise, code, label) => {
	await assert.rejects(promise, (err) => err?.code === code, label)
}

test('HB-974 addendum 43: the status view timestamp refuses past the wire epoch domain', () => {
	for (const bad of [MAX_SECONDS + 1, Number.MAX_SAFE_INTEGER]) {
		assert.throws(
			() => buildStatusViewReceiptNode({ id: 'S1', author: '628111@s.whatsapp.net', timestampSeconds: bad }),
			(err) => err?.code === 'status-interactions/invalid-input',
			`${bad} is refused`
		)
	}

	const node = buildStatusViewReceiptNode({ id: 'S1', author: '628111@s.whatsapp.net', timestampSeconds: MAX_SECONDS })
	assert.equal(node.attrs.t, String(MAX_SECONDS), 'the ceiling itself is inside the domain')
})

test('HB-974 addendum 43: the sticker reaction timestamp refuses past the ceiling', () => {
	for (const bad of [MAX_MS + 1, Number.MAX_SAFE_INTEGER]) {
		assert.throws(
			() => buildStickerReaction(KEY, '🔥', bad),
			(err) => err?.code === 'content/sticker-reaction-invalid-timestamp',
			`${bad} is refused structurally`
		)
	}

	const built = buildStickerReaction(KEY, '🔥', MAX_MS)
	assert.equal(built.content.reaction.senderTimestampMs, MAX_MS, 'the ceiling itself passes')
})

test('HB-974 addendum 43: reaction, pin, and poll-vote sender timestamps refuse past the ceiling', () => {
	assert.throws(
		() => buildOutgoing({ reaction: { key: KEY, text: '🔥', senderTimestampMs: MAX_MS + 1 } }),
		(err) => err?.code === 'content/invalid-number',
		'reaction past the ceiling'
	)
	assert.throws(
		() => buildOutgoing({ pin: { key: KEY, type: 'pin', senderTimestampMs: Number.MAX_SAFE_INTEGER } }),
		(err) => err?.code === 'content/invalid-number',
		'pin past the ceiling'
	)
	assert.throws(
		() =>
			buildOutgoing({
				pollVote: { pollKey: KEY, encPayload: new Uint8Array([1]), encIv: new Uint8Array([2]), senderTimestampMs: MAX_MS + 1 }
			}),
		(err) => err?.code === 'content/invalid-number',
		'poll vote past the ceiling'
	)
})

test('HB-974 addendum 43 control: ordinary sender timestamps still encode and parse', () => {
	const built = buildOutgoing({ reaction: { key: KEY, text: '🔥', senderTimestampMs: 1700000000000 } })
	const parsed = parseMessageProto(built.protoBytes)
	assert.equal(parsed.content.reaction.senderTimestampMs, 1700000000000)
	const atCeiling = buildOutgoing({ reaction: { key: KEY, text: '🔥', senderTimestampMs: MAX_MS } })
	assert.equal(parseMessageProto(atCeiling.protoBytes).content.reaction.senderTimestampMs, MAX_MS, 'the ceiling itself round-trips')
})
