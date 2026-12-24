// fix2133 (HB-982 addendum 251): decryptMessageEdit copied
// and decrypted an encPayload of any length in full before
// any verdict, although a lawful plaintext is a message
// proto bounded by the 2 MiB proto cap. The payload is now
// length-capped (proto cap + GCM tag) before the copy, with
// a structured verdict. Fully offline.

import assert from 'node:assert/strict'
import { createCipheriv, createHmac } from 'node:crypto'
import test from 'node:test'

import { decryptMessageEdit } from '../dist/esm/services/message-edit.js'
import { MAX_MESSAGE_PROTO_BYTES, buildMessageProto } from '../dist/esm/services/message-proto.js'

const SECRET = new Uint8Array(32).fill(0x5a)
const SENDER = '628222@s.whatsapp.net'
const EDITOR = '628333@s.whatsapp.net'
const ORIGINAL_ID = 'ORIG1'
const IV = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
const CAP = MAX_MESSAGE_PROTO_BYTES + 16

const utf8 = (text) => new TextEncoder().encode(text)
const hmac = (key, data) => new Uint8Array(createHmac('sha256', key).update(data).digest())

const encryptEdit = (text) => {
	const info = Buffer.concat([
		Buffer.from(utf8(ORIGINAL_ID)),
		Buffer.from(utf8(SENDER)),
		Buffer.from(utf8(EDITOR)),
		Buffer.from(utf8('Message Edit')),
		Buffer.from([0x01])
	])
	const key = hmac(hmac(new Uint8Array(32), SECRET), new Uint8Array(info))
	const cipher = createCipheriv('aes-256-gcm', Buffer.from(key), Buffer.from(IV))
	const body = Buffer.concat([cipher.update(Buffer.from(buildMessageProto({ text }))), cipher.final()])
	return new Uint8Array(Buffer.concat([body, cipher.getAuthTag()]))
}

const attempt = (encPayload) => () =>
	decryptMessageEdit({
		message: {
			secretEncryptedMessage: {
				targetMessageKey: { remoteJid: SENDER, fromMe: false, id: ORIGINAL_ID, participant: SENDER },
				encPayload,
				encIv: IV,
				secretEncType: 'MESSAGE_EDIT'
			}
		},
		messageSecret: SECRET,
		senderJid: SENDER,
		editorJid: EDITOR
	})

test('fix2133 control: a lawful edit still decrypts', () => {
	const result = attempt(encryptEdit('halo'))()
	assert.equal(result.originalMsgId, ORIGINAL_ID)
	assert.deepEqual(result.message.content, { text: 'halo' })
})

test('fix2133: an oversized payload refuses payload-too-large before decrypt', () => {
	for (const length of [CAP + 1, 4 * 1024 * 1024]) {
		assert.throws(attempt(new Uint8Array(length)), (err) => {
			assert.equal(err.code, 'messages/message-edit-payload-too-large')
			assert.equal(err.context?.length, length)
			assert.equal(err.context?.maxBytes, CAP)
			return true
		})
	}
})

test('fix2133 control: a payload exactly at the cap is judged by decryption, not the cap', () => {
	assert.throws(attempt(new Uint8Array(CAP)), (err) => err.code === 'messages/message-edit-decrypt-failed')
	assert.throws(attempt(new Uint8Array(32)), (err) => err.code === 'messages/message-edit-decrypt-failed')
})
