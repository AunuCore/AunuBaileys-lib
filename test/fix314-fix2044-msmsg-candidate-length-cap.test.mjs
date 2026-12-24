// fix2044 (HB-982 addendum 226): msmsg candidates had count/scan
// caps but no length cap, so megabyte-long candidates rode into
// HKDF/AAD and the result. Overlong candidates are not accepted
// (and consume no accepted slot); the direct derive/encrypt
// surfaces refuse overlong ids. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { decryptMsmsgBotMessage, deriveBotMessageKey, encryptMsmsgBotMessage } from '../dist/esm/services/meta-ai.js'

const SECRET = new Uint8Array(32).fill(9)
const IV = new Uint8Array(12).fill(3)
const HUGE = 'c'.repeat(100_000)

test('fix2044: overlong candidates do not consume the accepted slots', () => {
	const encrypted = encryptMsmsgBotMessage({
		plaintext: new TextEncoder().encode('hi'),
		secret: SECRET,
		iv: IV,
		messageId: 'MSG1',
		targetJid: '628111@s.whatsapp.net'
	})
	// Eight overlong candidates ahead of the right one: pre-fix
	// they filled every accepted slot and the right candidate
	// was never tried.
	const messageIdCandidates = Array.from({ length: 8 }, (_, i) => HUGE + i)
	messageIdCandidates.push('MSG1')
	const result = decryptMsmsgBotMessage({
		encrypted,
		secret: SECRET,
		messageIdCandidates,
		targetJidCandidates: [HUGE, '628111@s.whatsapp.net']
	})
	assert.equal(new TextDecoder().decode(result.plaintext), 'hi')
	assert.equal(result.messageId, 'MSG1')
	assert.equal(result.targetJid, '628111@s.whatsapp.net')
})

test('fix2044: derive/encrypt refuse overlong message id and target JID', () => {
	assert.throws(() => deriveBotMessageKey(SECRET, HUGE), (err) => err.code === 'meta-ai/invalid-message-id')
	assert.throws(
		() => encryptMsmsgBotMessage({ plaintext: new Uint8Array([1]), secret: SECRET, iv: IV, messageId: HUGE }),
		(err) => err.code === 'meta-ai/invalid-message-id'
	)
	assert.throws(
		() => encryptMsmsgBotMessage({ plaintext: new Uint8Array([1]), secret: SECRET, iv: IV, targetJid: HUGE }),
		(err) => err.code === 'meta-ai/invalid-target-jid'
	)
})

test('fix2044 control: ids at the cap still derive and round-trip', () => {
	assert.equal(deriveBotMessageKey(SECRET, 'c'.repeat(1024)).length, 32)
	const encrypted = encryptMsmsgBotMessage({ plaintext: new TextEncoder().encode('ok'), secret: SECRET, iv: IV, messageId: 'MSG2' })
	const result = decryptMsmsgBotMessage({ encrypted, secret: SECRET, messageIdCandidates: ['MSG2'] })
	assert.equal(new TextDecoder().decode(result.plaintext), 'ok')
})
