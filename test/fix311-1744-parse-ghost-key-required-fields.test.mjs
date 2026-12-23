// fix311-1744 — HB-609 addendum 151: key-bearing and
// required-field parse arms produced ghost records (empty key,
// empty required field) that committed and receipted, then
// refused every relay. Those arms now refuse structurally at
// parse; optional malformed fields degrade to absent.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { ProtoWriter } from '../dist/esm/kernel/session/index.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

const CHAT = '628111@s.whatsapp.net'
const keyBytes = (chat = CHAT, id = 'MSG1', participant) => {
	const writer = new ProtoWriter().stringField(1, chat).stringField(3, id)
	if (participant !== undefined) writer.stringField(4, participant)
	return writer.finish()
}
const wrap = (field, inner) => new ProtoWriter().bytesField(field, inner).finish()
const unknownShape = (err) => err instanceof KernelError && err.code === 'content/unknown-shape'

test('fix1744: a reaction with no key or no text refuses; a complete one parses', () => {
	const noKey = wrap(46, new ProtoWriter().stringField(2, '👍').finish())
	assert.throws(() => parseMessageProto(noKey), unknownShape)
	const noText = wrap(46, new ProtoWriter().bytesField(1, keyBytes()).finish())
	assert.throws(() => parseMessageProto(noText), unknownShape)
	const foreignChat = wrap(46, new ProtoWriter().bytesField(1, keyBytes('abc@evil.example')).stringField(2, '👍').finish())
	assert.throws(() => parseMessageProto(foreignChat), unknownShape)
	const good = buildMessageProto({ reaction: { key: { chat: CHAT, id: 'MSG1' }, text: '👍' } })
	assert.equal(parseMessageProto(good).content.reaction.text, '👍')
})

test('fix1744: delete and status-mention with incomplete keys refuse', () => {
	const deleteInner = new ProtoWriter().varintField(2, 0).finish()
	assert.throws(() => parseMessageProto(wrap(12, deleteInner)), unknownShape)
	const deleteGhost = new ProtoWriter().bytesField(1, keyBytes('', '')).varintField(2, 0).finish()
	assert.throws(() => parseMessageProto(wrap(12, deleteGhost)), unknownShape)
	const mentionGhost = new ProtoWriter().bytesField(1, keyBytes(CHAT, 'MSG1', 'not-a-user')).varintField(2, 25).finish()
	assert.throws(() => parseMessageProto(wrap(12, mentionGhost)), unknownShape)
	const goodDelete = buildMessageProto({ delete: { key: { chat: CHAT, id: 'MSG1' } } })
	assert.equal(parseMessageProto(goodDelete).content.delete.key.id, 'MSG1')
})

test('fix1744: pollVote without payload/IV or a complete key refuses', () => {
	const noVote = wrap(50, new ProtoWriter().bytesField(1, keyBytes()).finish())
	assert.throws(() => parseMessageProto(noVote), unknownShape)
	const vote = new ProtoWriter().bytesField(1, new Uint8Array([1, 2, 3])).finish()
	const noIv = wrap(50, new ProtoWriter().bytesField(1, keyBytes()).bytesField(2, vote).finish())
	assert.throws(() => parseMessageProto(noIv), unknownShape)
	const good = buildMessageProto({
		pollVote: { pollKey: { chat: CHAT, id: 'MSG1' }, encPayload: new Uint8Array([1]), encIv: new Uint8Array([2]) }
	})
	assert.equal(parseMessageProto(good).content.pollVote.encPayload.length, 1)
})

test('fix1744: required-field arms refuse empty required fields', () => {
	assert.throws(() => parseMessageProto(wrap(28, new ProtoWriter().finish())), unknownShape, 'groupInvite empty')
	assert.throws(() => parseMessageProto(wrap(4, new ProtoWriter().finish())), unknownShape, 'contact empty')
	assert.throws(() => parseMessageProto(wrap(13, new ProtoWriter().finish())), unknownShape, 'contacts empty')
	assert.throws(() => parseMessageProto(wrap(29, new ProtoWriter().finish())), unknownShape, 'templateReply empty')
	assert.throws(() => parseMessageProto(wrap(43, new ProtoWriter().finish())), unknownShape, 'buttonsResponse empty')
	assert.throws(() => parseMessageProto(wrap(39, new ProtoWriter().finish())), unknownShape, 'listReply empty')
	assert.throws(() => parseMessageProto(wrap(30, new ProtoWriter().finish())), unknownShape, 'product empty')
	assert.throws(() => parseMessageProto(wrap(75, new ProtoWriter().finish())), unknownShape, 'event empty')
	assert.throws(() => parseMessageProto(wrap(86, new ProtoWriter().finish())), unknownShape, 'stickerPack empty')
	assert.throws(() => parseMessageProto(wrap(88, new ProtoWriter().finish())), unknownShape, 'pollResult empty')
	assert.throws(() => parseMessageProto(wrap(128, new ProtoWriter().finish())), unknownShape, 'splitPaymentUpdate empty')
	assert.throws(() => parseMessageProto(wrap(78, new ProtoWriter().finish())), unknownShape, 'newsletterAdminInvite empty')
	assert.throws(() => parseMessageProto(wrap(113, new ProtoWriter().finish())), unknownShape, 'newsletterFollowerInvite empty')
	assert.throws(() => parseMessageProto(wrap(82, new ProtoWriter().finish())), unknownShape, 'secretEncrypted empty')
})

test('fix1744: complete required-field shapes still parse and relay', () => {
	const invite = buildMessageProto({ groupInvite: { groupJid: '120363000000000000@g.us', inviteCode: 'CODE1' } })
	assert.equal(parseMessageProto(invite).content.groupInvite.inviteCode, 'CODE1')
	const contacts = buildMessageProto({ contacts: { list: [{ displayName: 'A', vcard: 'BEGIN:VCARD' }] } })
	assert.equal(parseMessageProto(contacts).content.contacts.list[0].displayName, 'A')
	const event = buildMessageProto({ event: { name: 'Rapat', startTime: 1700000000000 } })
	assert.equal(parseMessageProto(event).content.event.name, 'Rapat')
})

test('fix1744: an optional malformed key degrades to absent, not a ghost', () => {
	const inner = new ProtoWriter().bytesField(1, keyBytes('', '')).varintField(3, 1).finish()
	const parsed = parseMessageProto(wrap(98, inner))
	assert.equal(parsed.content.statusNotification.responseMessageKey, undefined)
	assert.equal(parsed.content.statusNotification.type, 1)
})
