// fix311-1749 — HB-982 addendum 203: per-level field caps
// multiplied (1024 conversations x 1024 messages) with no
// total object bound on one history document. The decoder
// now charges every record against one written total and
// refuses past it. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { decodeHistorySync } from '../dist/esm/services/history-proto.js'

const varint = (value) => {
	const bytes = []
	let rest = value
	while (rest >= 0x80) {
		bytes.push((rest & 0x7f) | 0x80)
		rest = Math.floor(rest / 0x80)
	}

	bytes.push(rest)
	return bytes
}
const lenField = (field, payload) => [...varint((field << 3) | 2), ...varint(payload.length), ...payload]
const conversation = (messageCount) => {
	const id = lenField(1, [...new TextEncoder().encode('628111@s.whatsapp.net')])
	const messages = []
	for (let i = 0; i < messageCount; i += 1) {
		messages.push(...lenField(2, lenField(1, [])))
	}

	return new Uint8Array(lenField(2, [...id, ...messages]))
}
const documentOf = (conversations, perConversation) => {
	const parts = []
	for (let i = 0; i < conversations; i += 1) {
		parts.push(...conversation(perConversation))
	}

	return new Uint8Array(parts)
}

test('fix1749: a document past the total object cap is refused, not retained', () => {
	const small = decodeHistorySync(documentOf(2, 3))
	assert.equal(small.conversations.length, 2, 'control document decodes')
	assert.equal(small.conversations[0].messages.length, 3)
	assert.throws(
		() => decodeHistorySync(documentOf(200, 600)),
		(error) => error && typeof error.code === 'string' && error.code.includes('invalid-history-sync'),
		'200 conversations x 600 messages exceeds the written total'
	)
})
