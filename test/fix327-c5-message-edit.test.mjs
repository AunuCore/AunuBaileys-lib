// fix327-c5-message-edit.test.mjs — batch 3.0.27 cluster
// C5-recv, HB-1004 add.337 (fix1159): decryptMessageEdit
// read input.messageSecret (and the other input fields)
// without a guard, so a throwing input getter escaped
// raw instead of taking the module's structured verdict.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { decryptMessageEdit, deriveMessageEditKey } from '../dist/esm/services/message-edit.js'

const SECRET = new Uint8Array(32).fill(9)

test('HB-1004 add.337: throwing input getters take the structured verdict', () => {
	for (const field of ['messageSecret', 'message', 'senderJid', 'editorJid']) {
		const input = {
			message: {},
			messageSecret: SECRET,
			senderJid: '628222@s.whatsapp.net',
			editorJid: '628222@s.whatsapp.net'
		}
		Object.defineProperty(input, field, {
			get() {
				throw new Error(`${field} getter boom`)
			}
		})
		assert.throws(
			() => decryptMessageEdit(input),
			(error) => error instanceof KernelError && error.code === 'messages/message-edit-payload-missing',
			field
		)
	}
	// Controls: null input already structured; a bare node
	// without payload keeps its verdict.
	assert.throws(
		() => decryptMessageEdit(null),
		(error) => error instanceof KernelError && error.code === 'messages/message-edit-payload-missing'
	)
	assert.throws(
		() =>
			decryptMessageEdit({
				message: {},
				messageSecret: SECRET,
				senderJid: '628222@s.whatsapp.net',
				editorJid: '628222@s.whatsapp.net'
			}),
		(error) => error instanceof KernelError && error.code === 'messages/message-edit-payload-missing'
	)
	assert.equal(deriveMessageEditKey(SECRET, 'MSG1', '628222@s.whatsapp.net', '628222@s.whatsapp.net').length, 32)
})
