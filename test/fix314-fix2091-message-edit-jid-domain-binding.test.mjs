// fix2091 (HB-1018 addendum 128): requireNormalisedJid only
// rejected non-JIDs, so a group/newsletter/broadcast sender, a
// ghost-server editor, or a zero user part derived an edit key
// for an identity that cannot author a message, and a
// leading-zero spelling derived a different key than the
// canonical spelling of the same user. Sender/editor must now
// be a user-pn/user-lid address with a non-zero digit user
// part, canonicalised by dropping leading zeros (device still
// stripped). Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { deriveMessageEditKey } from '../dist/esm/services/message-edit.js'

const SECRET = new Uint8Array(32).fill(7)
const SENDER = '628111@s.whatsapp.net'
const EDITOR = '628222@s.whatsapp.net'
const derive = (sender, editor) => deriveMessageEditKey(SECRET, 'MSG1', sender, editor)
const invalid = (err) => err && err.code === 'messages/message-edit-jid-invalid'

for (const [label, sender, editor] of [
	['group sender', '120363000000000000@g.us', EDITOR],
	['newsletter editor', SENDER, '120363000000000000@newsletter'],
	['broadcast editor', SENDER, 'status@broadcast'],
	['ghost-server editor', SENDER, '628222@evil.example'],
	['zero lid user', '0@lid', EDITOR],
	['all-zero pn user', SENDER, '000@s.whatsapp.net'],
	['non-digit user', 'abc@s.whatsapp.net', EDITOR]
]) {
	test(`fix2091: ${label} refuses message-edit-jid-invalid`, () => {
		assert.throws(() => derive(sender, editor), invalid)
	})
}

test('fix2091: a leading-zero spelling derives the canonical key', () => {
	assert.deepEqual(derive('000628111@s.whatsapp.net', '000123@lid'), derive(SENDER, '123@lid'))
})

test('fix2091 control: user-pn and user-lid senders still derive, device stripped', () => {
	assert.equal(derive(SENDER, EDITOR).length, 32)
	assert.deepEqual(derive('628111:4@s.whatsapp.net', EDITOR), derive(SENDER, EDITOR))
	assert.equal(derive('123456789@lid', '987654321@lid').length, 32)
})
