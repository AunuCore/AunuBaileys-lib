// fix325-coord14-pdo-scheduled-proto.test.mjs — batch 3.0.25
// COORD14 items 391 (HB-1063 add. 2), 396 (HB-1031 add. 3),
// 398 (HB-953 add. 7).
//
// 391: snapshotPdoResendKey accepted whitespace/control ids
// and ghost domains, surfacing fabricated identities on
// messages.unrecoverable.
// 396: the scheduled target binding had no significant-
// segment cap — a 40-digit ghost scheduled while the send
// path refused it.
// 398: the message-key encoder's digit binding had no
// segment cap and no chat length cap — a 40-digit chat
// encoded into a key no real message can match.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { classifyPdoResponse, correlatePdoResponse } from '../dist/esm/services/pdo-resend.js'
import { scheduledTargetKindOf } from '../dist/esm/services/scheduled.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const GOOD_KEY = { remoteJid: PEER, id: 'MSG1', fromMe: false }
const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

// ---- item 391 / HB-1063 addendum 2 -------------------------------------------

test('item 391: whitespace/control pending-key ids correlate to nothing', () => {
	for (const id of [' MSG1', 'MSG1 ', 'MSG 1', 'MSG\u00011', '\u200bMSG1', 'MSG1\u202e']) {
		const pending = new Map([['REQ1', { ...GOOD_KEY, id }]])
		assert.equal(correlatePdoResponse('REQ1', pending), undefined, JSON.stringify(id))
	}
})

test('item 391: ghost-domain and malformed remoteJid/participant correlate to nothing', () => {
	const badKeys = [
		{ ...GOOD_KEY, remoteJid: '628222@evil.example' },
		{ ...GOOD_KEY, remoteJid: ' 628222@s.whatsapp.net' },
		{ ...GOOD_KEY, remoteJid: 'abc@s.whatsapp.net' },
		{ ...GOOD_KEY, remoteJid: `${'1'.repeat(40)}@s.whatsapp.net` },
		{ ...GOOD_KEY, participant: '628333@evil.example' },
		{ ...GOOD_KEY, participant: '628333@g.us' },
		{ ...GOOD_KEY, participant: ' 628333@s.whatsapp.net' },
		{ ...GOOD_KEY, participant: `${'1'.repeat(40)}@lid` }
	]
	for (const key of badKeys) {
		const pending = new Map([['REQ1', key]])
		assert.equal(correlatePdoResponse('REQ1', pending), undefined, JSON.stringify(key))
		const verdict = classifyPdoResponse({
			responseFrom: SELF,
			ownJids: [SELF],
			requestId: 'REQ1',
			pending,
			payloadBytes: new Uint8Array([1, 2, 3])
		})
		assert.equal(verdict.kind, 'unrecoverable', 'no fabricated identity is accepted')
		assert.equal(verdict.key, undefined, 'no fabricated identity surfaces on the verdict')
	}
})

test('item 391 control: sound keys still correlate, including group and status remotes', () => {
	assert.deepEqual(correlatePdoResponse('REQ1', new Map([['REQ1', GOOD_KEY]])), GOOD_KEY)
	const groupKey = { remoteJid: '120363001@g.us', id: 'MSG2', fromMe: false, participant: PEER }
	assert.deepEqual(correlatePdoResponse('REQ1', new Map([['REQ1', groupKey]])), groupKey)
	const statusKey = { remoteJid: 'status@broadcast', id: 'MSG3', fromMe: false, participant: PEER }
	assert.deepEqual(correlatePdoResponse('REQ1', new Map([['REQ1', statusKey]])), statusKey)
	const lidKey = { remoteJid: '111222333@lid', id: 'MSG4', fromMe: true }
	assert.deepEqual(correlatePdoResponse('REQ1', new Map([['REQ1', lidKey]])), lidKey)
})

// ---- item 396 / HB-1031 addendum 3 -------------------------------------------

test('item 396: a 40-digit scheduled target is refused at the binding', () => {
	const ghost = '1'.repeat(40)
	for (const target of [`${ghost}@s.whatsapp.net`, `${ghost}@lid`, `${ghost}@g.us`, `628222-${ghost}@g.us`, `${ghost}@newsletter`]) {
		assert.throws(() => scheduledTargetKindOf(target), hasCode('scheduled/invalid-target'), target)
	}
})

test('item 396 control: sound and leading-zero scheduled targets still classify', () => {
	assert.equal(scheduledTargetKindOf(PEER), 'chat')
	assert.equal(scheduledTargetKindOf('120363001@g.us'), 'chat')
	assert.equal(scheduledTargetKindOf('628222-1700000000@g.us'), 'chat')
	assert.equal(scheduledTargetKindOf('120363001@newsletter'), 'newsletter')
	// Leading zeros do not count against the significant cap.
	assert.equal(scheduledTargetKindOf(`${'0'.repeat(39)}628001@s.whatsapp.net`), 'chat')
	assert.equal(scheduledTargetKindOf(`${'1'.repeat(32)}@s.whatsapp.net`), 'chat', '32 significant digits sit at the cap')
	assert.throws(() => scheduledTargetKindOf(`${'1'.repeat(33)}@s.whatsapp.net`), hasCode('scheduled/invalid-target'), '33 significant digits pass it')
})

// ---- item 398 / HB-953 addendum 7 --------------------------------------------

const reactionProto = (key) => buildMessageProto({ reaction: { key, text: 'ok' } })

test('item 398: a 40-digit key chat or participant refuses to encode', () => {
	const ghost = '1'.repeat(40)
	assert.throws(() => reactionProto({ chat: `${ghost}@s.whatsapp.net`, id: 'M1' }), hasCode('content/invalid-message-key'))
	assert.throws(() => reactionProto({ chat: `${ghost}@g.us`, id: 'M1' }), hasCode('content/invalid-message-key'))
	assert.throws(() => reactionProto({ chat: '120363001@g.us', id: 'M1', participant: `${ghost}@s.whatsapp.net` }), hasCode('content/invalid-message-key'))
	assert.throws(() => reactionProto({ chat: `${'1'.repeat(300)}@s.whatsapp.net`, id: 'M1' }), hasCode('content/invalid-message-key'), 'the chat length cap refuses too')
})

test('item 398 control: sound keys still encode, leading zeros included', () => {
	assert.ok(reactionProto({ chat: PEER, id: 'M1' }).length > 0)
	assert.ok(reactionProto({ chat: '120363001@g.us', id: 'M1', participant: PEER }).length > 0)
	assert.ok(reactionProto({ chat: `${'0'.repeat(39)}628001@s.whatsapp.net`, id: 'M1' }).length > 0, 'leading zeros strip before the cap')
	assert.ok(reactionProto({ chat: 'status@broadcast', id: 'M1', participant: PEER }).length > 0)
	assert.throws(() => reactionProto({ chat: '628222@evil.example', id: 'M1' }), hasCode('content/invalid-message-key'), 'the domain binding from addendum 1 still stands')
})
