// fix2364 (HB-795 addendum 158): a lawful decrypt input,
// message secret, add-on node, edit payload or edit IV
// carrying the definitive failure fields still decrypted
// the edit (and a definitive secret still derived its
// key), although the material stated failure. Each
// carrier now takes the verdict its site already gives
// malformed material, the secret the
// messages/message-edit-secret-invalid verdict an
// error-only secret already took. Fully offline.

import assert from 'node:assert/strict'
import { createCipheriv } from 'node:crypto'
import test from 'node:test'

import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { decryptMessageEdit, deriveMessageEditKey } from '../dist/esm/services/message-edit.js'

const withFields = (value, fields) => Object.assign(value, fields)
const SECRET = new Uint8Array(32).fill(0x42)
const IV = new Uint8Array(12).fill(3)
const SENDER = '628222@s.whatsapp.net'
const EDITOR = '628333@s.whatsapp.net'
const ORIGINAL_ID = 'ORIG1'

const makeNode = () => {
	const key = deriveMessageEditKey(new Uint8Array(SECRET), ORIGINAL_ID, SENDER, EDITOR)
	const cipher = createCipheriv('aes-256-gcm', Buffer.from(key), Buffer.from(IV))
	const body = Buffer.concat([cipher.update(Buffer.from(buildMessageProto({ text: 'halo edit' }))), cipher.final()])
	return {
		targetMessageKey: { chat: SENDER, id: ORIGINAL_ID },
		encPayload: new Uint8Array(Buffer.concat([body, cipher.getAuthTag()])),
		encIv: new Uint8Array(IV),
		secretEncType: 2
	}
}
const makeInput = (node = makeNode()) => ({
	message: { secretEncryptedMessage: node },
	messageSecret: new Uint8Array(SECRET),
	senderJid: SENDER,
	editorJid: EDITOR
})
const expectCode = (code, run) => assert.throws(run, (error) => error?.code === code)

test('fix2364 control: a lawful edit decrypts and its key derives', () => {
	const result = decryptMessageEdit(makeInput())
	assert.equal(result.originalMsgId, ORIGINAL_ID)
	assert.deepEqual(result.message.content, { text: 'halo edit' })
	assert.equal(deriveMessageEditKey(new Uint8Array(SECRET), ORIGINAL_ID, SENDER, EDITOR).length, 32)
})

for (const [label, fields] of [
	['an error field', { error: 'edit read failed' }],
	['acknowledged false', { acknowledged: false }],
	['a non-empty errors field', { errors: ['edit read failed'] }]
]) {
	test(`fix2364: a decrypt input with ${label} is refused`, () => {
		expectCode('messages/message-edit-payload-missing', () => decryptMessageEdit(withFields(makeInput(), fields)))
	})

	test(`fix2364: a message secret with ${label} is refused`, () => {
		const input = makeInput()
		input.messageSecret = withFields(new Uint8Array(SECRET), fields)
		expectCode('messages/message-edit-secret-invalid', () => decryptMessageEdit(input))
	})

	test(`fix2364: a secret with ${label} derives no key`, () => {
		expectCode('messages/message-edit-secret-invalid', () =>
			deriveMessageEditKey(withFields(new Uint8Array(SECRET), fields), ORIGINAL_ID, SENDER, EDITOR)
		)
	})

	test(`fix2364: an add-on node with ${label} is refused`, () => {
		expectCode('messages/message-edit-payload-missing', () =>
			decryptMessageEdit(makeInput(withFields(makeNode(), fields)))
		)
	})

	test(`fix2364: an edit payload with ${label} is refused`, () => {
		const node = makeNode()
		node.encPayload = withFields(node.encPayload, fields)
		expectCode('messages/message-edit-payload-missing', () => decryptMessageEdit(makeInput(node)))
	})

	test(`fix2364: an edit IV with ${label} is refused`, () => {
		const node = makeNode()
		node.encIv = withFields(node.encIv, fields)
		expectCode('messages/message-edit-iv-invalid', () => decryptMessageEdit(makeInput(node)))
	})
}

test('fix2364 contrast: an error-only secret is refused', () => {
	const input = makeInput()
	input.messageSecret = { error: 'edit read failed' }
	expectCode('messages/message-edit-secret-invalid', () => decryptMessageEdit(input))
})

test('fix2364 legacy: empty failure spellings still decrypt', () => {
	for (const fields of [{ error: 0 }, { error: [] }, { error: '' }, { errors: [] }]) {
		const input = makeInput()
		input.messageSecret = withFields(new Uint8Array(SECRET), fields)
		assert.equal(decryptMessageEdit(input).originalMsgId, ORIGINAL_ID)
	}
})
