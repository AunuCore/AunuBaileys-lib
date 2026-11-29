// Fix-All 3.0.1 regression tests: D-1475-A — decrypting an encrypted
// message-edit add-on (a secret-encrypted message node whose secret
// type is MESSAGE_EDIT).
//
// The fixture is built in the opposite direction with raw node:crypto,
// straight from the behaviour specification, never through the module
// under test:
//   info  = utf8(originalMsgId) | utf8(senderJid) | utf8(editorJid) |
//           utf8('Message Edit') | 0x01     (JIDs device-stripped)
//   key0  = HMAC-SHA256(key = 32 zero bytes, data = messageSecret)
//   key   = HMAC-SHA256(key = key0, data = info)
//   wire  = AES-256-GCM(key, iv12, proto Message bytes), tag appended
// Decryption must return the same parsed message, and every validation
// breach must surface as a structured KernelError with a stable code.

import assert from 'node:assert/strict'
import { createCipheriv, createHmac } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { decryptMessageEdit, isEncryptedMessageEdit } from '../dist/esm/services/message-edit.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'

const SECRET = new Uint8Array(32).fill(0x5a)
const CHAT = '628111@s.whatsapp.net'
const SENDER = '628222@s.whatsapp.net'
const EDITOR = '628333@s.whatsapp.net'
const ORIGINAL_ID = 'ORIGMSG1'
const IV = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])

const utf8 = (text) => new TextEncoder().encode(text)

const hmac = (key, data) => new Uint8Array(createHmac('sha256', key).update(data).digest())

const deriveKey = (secret, originalMsgId, senderJid, editorJid) => {
	const info = Buffer.concat([
		Buffer.from(utf8(originalMsgId)),
		Buffer.from(utf8(senderJid)),
		Buffer.from(utf8(editorJid)),
		Buffer.from(utf8('Message Edit')),
		Buffer.from([0x01])
	])
	const key0 = hmac(new Uint8Array(32), secret)
	return hmac(key0, new Uint8Array(info))
}

const encryptEdit = ({ secret = SECRET, iv = IV, senderJid = SENDER, editorJid = EDITOR, originalMsgId = ORIGINAL_ID, text = 'Isi hasil edit' } = {}) => {
	const key = deriveKey(secret, originalMsgId, senderJid, editorJid)
	const plaintext = buildMessageProto({ text })
	const cipher = createCipheriv('aes-256-gcm', Buffer.from(key), Buffer.from(iv))
	const body = Buffer.concat([cipher.update(Buffer.from(plaintext)), cipher.final()])
	return new Uint8Array(Buffer.concat([body, cipher.getAuthTag()]))
}

const editNode = (overrides = {}) => ({
	targetMessageKey: { remoteJid: CHAT, fromMe: false, id: ORIGINAL_ID, participant: SENDER },
	encPayload: encryptEdit(),
	encIv: IV,
	secretEncType: 'MESSAGE_EDIT',
	...overrides
})

const editMessage = (overrides = {}) => ({ secretEncryptedMessage: editNode(overrides) })

const expectCode = (code, fn) => {
	assert.throws(fn, (err) => {
		assert.ok(err instanceof KernelError, `expected a KernelError, got ${String(err)}`)
		assert.equal(err.code, code)
		return true
	})
}

test('D-1475-A: decrypts an encrypted message edit back to the edited message', () => {
	const result = decryptMessageEdit({
		message: editMessage(),
		messageSecret: SECRET,
		senderJid: SENDER,
		editorJid: EDITOR
	})
	assert.equal(result.originalMsgId, ORIGINAL_ID)
	assert.deepEqual(result.message.content, { text: 'Isi hasil edit' })
})

test('D-1475-A: accepts the bare secret node without the message wrapper', () => {
	const result = decryptMessageEdit({
		message: editNode(),
		messageSecret: SECRET,
		senderJid: SENDER,
		editorJid: EDITOR
	})
	assert.deepEqual(result.message.content, { text: 'Isi hasil edit' })
})

test('D-1475-A: device-suffixed JIDs are normalised before key derivation', () => {
	const result = decryptMessageEdit({
		message: editMessage(),
		messageSecret: SECRET,
		senderJid: '628222:5@s.whatsapp.net',
		editorJid: '628333:12@s.whatsapp.net'
	})
	assert.deepEqual(result.message.content, { text: 'Isi hasil edit' })
})

test('D-1475-A: predicate recognises the encrypted-edit shape and rejects other shapes', () => {
	assert.equal(isEncryptedMessageEdit(editMessage()), true)
	assert.equal(isEncryptedMessageEdit(editNode()), true)
	assert.equal(isEncryptedMessageEdit(editNode({ secretEncType: 2 })), true)
	assert.equal(isEncryptedMessageEdit(editMessage({ secretEncType: 'EVENT_EDIT' })), false)
	assert.equal(isEncryptedMessageEdit({ conversation: 'halo' }), false)
	assert.equal(isEncryptedMessageEdit({ secretEncryptedMessage: { encPayload: new Uint8Array(4) } }), false)
	assert.equal(isEncryptedMessageEdit(null), false)
	assert.equal(isEncryptedMessageEdit(undefined), false)
	assert.equal(isEncryptedMessageEdit('MESSAGE_EDIT'), false)
})

test('D-1475-A: a message secret that is not exactly 32 bytes is rejected', () => {
	for (const length of [31, 33]) {
		expectCode('messages/message-edit-secret-invalid', () =>
			decryptMessageEdit({
				message: editMessage(),
				messageSecret: new Uint8Array(length),
				senderJid: SENDER,
				editorJid: EDITOR
			})
		)
	}
})

test('D-1475-A: an IV that is not exactly 12 bytes is rejected', () => {
	for (const length of [11, 13]) {
		expectCode('messages/message-edit-iv-invalid', () =>
			decryptMessageEdit({
				message: editMessage({ encIv: new Uint8Array(length) }),
				messageSecret: SECRET,
				senderJid: SENDER,
				editorJid: EDITOR
			})
		)
	}
})

test('D-1475-A: a missing payload is rejected', () => {
	const node = editNode()
	delete node.encPayload
	expectCode('messages/message-edit-payload-missing', () =>
		decryptMessageEdit({ message: { secretEncryptedMessage: node }, messageSecret: SECRET, senderJid: SENDER, editorJid: EDITOR })
	)
	expectCode('messages/message-edit-payload-missing', () =>
		decryptMessageEdit({ message: { conversation: 'halo' }, messageSecret: SECRET, senderJid: SENDER, editorJid: EDITOR })
	)
})

test('D-1475-A: a missing original message id is rejected', () => {
	const node = editNode({ targetMessageKey: { remoteJid: CHAT, fromMe: false } })
	expectCode('messages/message-edit-target-missing', () =>
		decryptMessageEdit({ message: { secretEncryptedMessage: node }, messageSecret: SECRET, senderJid: SENDER, editorJid: EDITOR })
	)
})

test('D-1475-A: a wrong secret type is rejected', () => {
	expectCode('messages/message-edit-wrong-type', () =>
		decryptMessageEdit({
			message: editMessage({ secretEncType: 'EVENT_EDIT' }),
			messageSecret: SECRET,
			senderJid: SENDER,
			editorJid: EDITOR
		})
	)
})

test('D-1475-A: missing or malformed sender / editor JIDs are rejected', () => {
	expectCode('messages/message-edit-jid-invalid', () =>
		decryptMessageEdit({ message: editMessage(), messageSecret: SECRET, senderJid: 'bukan-jid', editorJid: EDITOR })
	)
	expectCode('messages/message-edit-jid-invalid', () =>
		decryptMessageEdit({ message: editMessage(), messageSecret: SECRET, senderJid: SENDER, editorJid: '' })
	)
	expectCode('messages/message-edit-jid-invalid', () =>
		decryptMessageEdit({ message: editMessage(), messageSecret: SECRET, editorJid: EDITOR })
	)
})

test('D-1475-A: a tampered payload fails authentication with a structured error', () => {
	const payload = encryptEdit()
	payload[0] = (payload[0] ?? 0) ^ 0xff
	expectCode('messages/message-edit-decrypt-failed', () =>
		decryptMessageEdit({
			message: editMessage({ encPayload: payload }),
			messageSecret: SECRET,
			senderJid: SENDER,
			editorJid: EDITOR
		})
	)
})
