// fix1462 (HB-795 addendum 97): the server-scheduled
// conditional reveal was unallocated — only the local
// envelope existed. The recorded donor form now builds:
// AES-256-GCM seal over the message proto with separate
// encIv/encPayload, carried as a secretEncryptedMessage
// of type SCHEDULED_MESSAGE (3) with the reveal key id,
// gated to text/extendedText/image/video content and
// chat/group targets. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import {
	buildServerScheduledMessage,
	openScheduledMessage,
	parseServerScheduledMessage,
	sealScheduledMessage
} from '../dist/esm/services/scheduled.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const CHAT = '628222@s.whatsapp.net'
const GROUP = '120363000000000000@g.us'
const KEY = new Uint8Array(32).fill(9)
const IV = new Uint8Array(12).fill(4)
const NOW = 1_700_000_000

const input = (overrides = {}) => ({
	chatId: CHAT,
	messageId: 'SCHED1',
	content: { text: 'nanti ya' },
	scheduleAtSeconds: NOW + 3600,
	nowSeconds: NOW,
	revealKey: KEY,
	revealKeyId: 'rk-1',
	iv: IV,
	...overrides
})

test('fix1462: the seal carries encIv and encPayload separately and opens back', () => {
	const sealed = sealScheduledMessage({ extendedText: { text: 'halo terjadwal' } }, KEY, { iv: IV })
	assert.deepEqual(sealed.encIv, IV)
	assert.ok(sealed.encPayload.length > 16, 'payload carries ciphertext plus tag')
	assert.deepEqual(openScheduledMessage(sealed, KEY), { extendedText: { text: 'halo terjadwal' } })
	assert.throws(() => openScheduledMessage(sealed, new Uint8Array(32).fill(1)), hasCode('scheduled/reveal-decrypt-failed'))
	const tampered = { encIv: sealed.encIv, encPayload: new Uint8Array(sealed.encPayload) }
	tampered.encPayload[0] ^= 0xff
	assert.throws(() => openScheduledMessage(tampered, KEY), hasCode('scheduled/reveal-decrypt-failed'))
})

test('fix1462: the built reveal is a type-3 secretEncryptedMessage naming its own key', () => {
	const built = buildServerScheduledMessage(input())
	assert.equal(built.scheduleAtSeconds, NOW + 3600)
	assert.equal(built.revealKeyId, 'rk-1')
	assert.deepEqual(built.revealKey, KEY)
	const wrapped = built.content.secretEncryptedMessage
	assert.equal(wrapped.secretEncType, 3)
	assert.equal(wrapped.remoteKeyId, 'rk-1')
	assert.deepEqual(wrapped.targetMessageKey, { chat: CHAT, id: 'SCHED1', fromMe: true })
	assert.deepEqual(wrapped.encIv, IV)

	// The content rides the recorded proto layout (Message
	// field 82) and parses back through the tree parser.
	const parsed = parseMessageProto(buildMessageProto(built.content))
	const opened = parseServerScheduledMessage(parsed.content, KEY)
	assert.deepEqual(opened.content, { text: 'nanti ya' })
	assert.equal(opened.revealKeyId, 'rk-1')
	assert.deepEqual(opened.targetMessageKey, { chat: CHAT, id: 'SCHED1', fromMe: true })
})

test('fix1462: the recorded gates refuse hosted/newsletter/broadcast targets and unschedulable content', () => {
	assert.throws(() => buildServerScheduledMessage(input({ chatId: '628222@hosted' })), hasCode('scheduled/invalid-target'))
	assert.throws(() => buildServerScheduledMessage(input({ chatId: '120363999999999999@newsletter' })), hasCode('scheduled/invalid-target'))
	assert.throws(() => buildServerScheduledMessage(input({ chatId: 'status@broadcast' })), hasCode('scheduled/invalid-target'))
	assert.throws(
		() => buildServerScheduledMessage(input({ content: { reaction: { key: { chat: CHAT, id: 'X', fromMe: false }, text: 'ok' } } })),
		hasCode('scheduled/unsupported-content')
	)
	assert.throws(
		() => buildServerScheduledMessage(input({ content: { secretEncryptedMessage: { targetMessageKey: { chat: CHAT, id: 'X' }, secretEncType: 2 } } })),
		hasCode('scheduled/unsupported-content')
	)
	assert.throws(
		() =>
			buildServerScheduledMessage(
				input({
					content: {
						image: {
							url: 'https://mmg.whatsapp.net/v/t62.7118-24/abc.enc',
							mediaKey: new Uint8Array(32).fill(1),
							fileEncSha256: new Uint8Array(32).fill(2),
							fileSha256: new Uint8Array(32).fill(3),
							fileLength: 100,
							mimetype: 'image/jpeg',
							viewOnce: true
						}
					}
				})
			),
		hasCode('scheduled/unsupported-content')
	)
	assert.throws(() => buildServerScheduledMessage(input({ scheduleAtSeconds: NOW + 60 })), hasCode('scheduled/invalid-window'))
})

test('fix1462: a type-2 edit add-on does not open through the scheduled surface', () => {
	const built = buildServerScheduledMessage(input({ chatId: GROUP }))
	const editShaped = {
		secretEncryptedMessage: { ...built.content.secretEncryptedMessage, secretEncType: 2 }
	}
	assert.throws(() => parseServerScheduledMessage(editShaped, KEY), hasCode('scheduled/unsupported-content'))
	assert.throws(() => parseServerScheduledMessage({ text: 'x' }, KEY), hasCode('scheduled/invalid-input'))
})
