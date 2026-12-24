// fix2043 (HB-982 addendum 225): the original message id had no
// length cap in either gate, so a megabyte-long id derived a key
// and echoed whole in error context. Overlong now refuses at
// both gates. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { decryptMessageEdit, deriveMessageEditKey } from '../dist/esm/services/message-edit.js'

const SECRET = new Uint8Array(32).fill(7)
const SENDER = '628111@s.whatsapp.net'
const EDITOR = '628222@s.whatsapp.net'

test('fix2043: deriveMessageEditKey refuses an overlong original id', () => {
	assert.throws(
		() => deriveMessageEditKey(SECRET, 'i'.repeat(100_000), SENDER, EDITOR),
		(err) => err.code === 'messages/message-edit-target-missing'
	)
	assert.throws(
		() => deriveMessageEditKey(SECRET, 'i'.repeat(1025), SENDER, EDITOR),
		(err) => err.code === 'messages/message-edit-target-missing'
	)
})

test('fix2043: decryptMessageEdit refuses an overlong target id before decrypt', () => {
	const message = {
		secretEncType: 'MESSAGE_EDIT',
		targetMessageKey: { id: 'i'.repeat(100_000) },
		encPayload: new Uint8Array(32).fill(1),
		encIv: new Uint8Array(12).fill(2)
	}
	assert.throws(
		() => decryptMessageEdit({ message, messageSecret: SECRET, senderJid: SENDER, editorJid: EDITOR }),
		(err) => err.code === 'messages/message-edit-target-missing'
	)
})

test('fix2043 control: an id at the cap still derives a 32-byte key', () => {
	assert.equal(deriveMessageEditKey(SECRET, 'i'.repeat(1024), SENDER, EDITOR).length, 32)
	assert.equal(deriveMessageEditKey(SECRET, 'ABC123', SENDER, EDITOR).length, 32)
})
