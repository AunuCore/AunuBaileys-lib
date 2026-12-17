// fix327-c6-edit-getter.test.mjs — batch 3.0.27 cluster
// C6-send item 49 (HB-1004 add. 325): a hostile getter on
// the edit add-on node (or on the input record around it)
// escaped decryptMessageEdit / isEncryptedMessageEdit as a
// raw host throw with no structured code, although the
// module promises every validation breach is a KernelError
// with a stable code.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { decryptMessageEdit, isEncryptedMessageEdit } from '../dist/esm/services/message-edit.js'

const codeOf = (err) => (err !== null && typeof err === 'object' ? err.code : undefined)
const SECRET = new Uint8Array(32).fill(7)
const SENDER = '628222@s.whatsapp.net'
const EDITOR = '628222@s.whatsapp.net'

const hostile = (field) => {
	const node = { secretEncType: 'MESSAGE_EDIT', encPayload: new Uint8Array(40).fill(3), encIv: new Uint8Array(12).fill(4), targetMessageKey: { id: 'ORIG1' } }
	Object.defineProperty(node, field, {
		get() {
			throw new Error('hostile getter')
		}
	})
	return node
}

test('HB-1004 add.325: a throwing secretEncType getter refuses structured, never raw', () => {
	assert.throws(
		() => decryptMessageEdit({ message: hostile('secretEncType'), messageSecret: SECRET, senderJid: SENDER, editorJid: EDITOR }),
		(err) => typeof codeOf(err) === 'string' && codeOf(err).startsWith('messages/message-edit-')
	)
})

test('HB-1004 add.325: throwing payload/IV/target getters refuse structured', () => {
	for (const field of ['encPayload', 'encIv', 'targetMessageKey']) {
		assert.throws(
			() => decryptMessageEdit({ message: hostile(field), messageSecret: SECRET, senderJid: SENDER, editorJid: EDITOR }),
			(err) => typeof codeOf(err) === 'string' && codeOf(err).startsWith('messages/message-edit-'),
			`field ${field}`
		)
	}
	const node = hostile('secretEncType')
	assert.throws(
		() => decryptMessageEdit({ message: { secretEncryptedMessage: node }, messageSecret: SECRET, senderJid: SENDER, editorJid: EDITOR }),
		(err) => typeof codeOf(err) === 'string' && codeOf(err).startsWith('messages/message-edit-')
	)
})

test('HB-1004 add.325: a throwing input getter refuses structured', () => {
	const input = { messageSecret: SECRET, senderJid: SENDER, editorJid: EDITOR }
	Object.defineProperty(input, 'message', {
		get() {
			throw new Error('hostile getter')
		}
	})
	assert.throws(
		() => decryptMessageEdit(input),
		(err) => typeof codeOf(err) === 'string' && codeOf(err).startsWith('messages/message-edit-')
	)
	const secretHostile = { message: hostile('secretEncType'), senderJid: SENDER, editorJid: EDITOR }
	Object.defineProperty(secretHostile, 'messageSecret', {
		get() {
			throw new Error('hostile getter')
		}
	})
	assert.throws(
		() => decryptMessageEdit(secretHostile),
		(err) => typeof codeOf(err) === 'string' && codeOf(err).startsWith('messages/message-edit-')
	)
})

test('HB-1004 add.325: isEncryptedMessageEdit answers false on a hostile node instead of throwing raw', () => {
	assert.equal(isEncryptedMessageEdit(hostile('secretEncType')), false)
	assert.equal(isEncryptedMessageEdit({ secretEncryptedMessage: hostile('secretEncType') }), false)
	const wrapper = {}
	Object.defineProperty(wrapper, 'secretEncryptedMessage', {
		get() {
			throw new Error('hostile getter')
		}
	})
	assert.equal(isEncryptedMessageEdit(wrapper), false)
})

test('HB-1004 add.325 control: a healthy edit node still reads as an edit', () => {
	assert.equal(isEncryptedMessageEdit({ secretEncType: 'MESSAGE_EDIT' }), true)
	assert.equal(isEncryptedMessageEdit({ secretEncType: 2 }), true)
	assert.equal(isEncryptedMessageEdit({ secretEncType: 'OTHER' }), false)
	assert.equal(isEncryptedMessageEdit(null), false)
})
