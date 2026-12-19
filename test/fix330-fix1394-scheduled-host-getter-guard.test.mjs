// fix1394 (HB-1004 addendum 347): encodeScheduledMessage
// read its input fields (chatId, sendAtSeconds, nowSeconds,
// content, id, iv) without a guard — a throwing host getter
// escaped as that raw Error instead of the structured
// scheduled/invalid-input verdict. The fields are now read
// through the guarded hostRead.

import assert from 'node:assert/strict'
import test from 'node:test'

import { encodeScheduledMessage, generateRevealKey } from '../dist/esm/services/scheduled.js'

const NOW = 1_700_000_000
const healthy = () => ({
	chatId: '628123@s.whatsapp.net',
	content: { text: 'later' },
	sendAtSeconds: NOW + 3600,
	nowSeconds: NOW
})

const withThrowingGetter = (field) => {
	const input = healthy()
	Object.defineProperty(input, field, {
		enumerable: true,
		get() {
			throw new Error('getter boom')
		}
	})
	return input
}

test('fix1394: a throwing getter on any schedule field takes the structured invalid-input verdict', () => {
	const key = generateRevealKey()
	for (const field of ['chatId', 'sendAtSeconds', 'nowSeconds', 'content', 'id', 'iv']) {
		assert.throws(
			() => encodeScheduledMessage(withThrowingGetter(field), key),
			(err) => err.code === 'scheduled/invalid-input' && !(err instanceof TypeError),
			`field ${field} must refuse structurally`
		)
	}
})

test('fix1394 control: a healthy input still encodes', () => {
	const envelope = encodeScheduledMessage(healthy(), generateRevealKey())
	assert.ok(envelope.bytes.length > 0)
	assert.equal(envelope.chatId, '628123@s.whatsapp.net')
	assert.equal(envelope.sendAtSeconds, NOW + 3600)
})
