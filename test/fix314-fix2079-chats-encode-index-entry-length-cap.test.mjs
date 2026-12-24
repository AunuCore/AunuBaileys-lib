// fix2079 (HB-982 addendum 242): ChatsService.encodeIndex
// capped the entry count but not entry length — one
// 1.000.000-char entry, or 8192 entries of 10.000 chars,
// encoded whole. Per-entry and total length cap now, before
// the stringify. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ChatsService } from '../dist/esm/services/chats.js'

const invalidRequest = (err) => err.code === 'service/invalid-request'

test('fix2079: an over-long entry refuses', () => {
	assert.throws(() => ChatsService.encodeIndex(['1'.repeat(1_000_000)]), invalidRequest)
	assert.throws(() => ChatsService.encodeIndex(['a'.repeat(1025)]), invalidRequest)
})

test('fix2079: many large entries refuse on the total bound', () => {
	const index = Array.from({ length: 8192 }, () => 'a'.repeat(1024))
	assert.throws(() => ChatsService.encodeIndex(index), invalidRequest)
})

test('fix2079 control: a lawful index still encodes', () => {
	const encoded = ChatsService.encodeIndex(['archive', '628111@s.whatsapp.net', 'b'.repeat(1024)])
	assert.equal(JSON.parse(new TextDecoder().decode(encoded)).length, 3)
})
