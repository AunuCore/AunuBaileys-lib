// fix2367 (HB-862 addendum 1): scheduled reveal material
// (plaintext, reveal key, IV, options, payload, envelope
// bytes) carrying the definitive failure fields was still
// encrypted/decrypted although the material read was
// stated failed. It now refuses the scheduled/* verdict
// of its own path. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	decodeScheduledMessage,
	decryptWithRevealKey,
	encodeScheduledMessage,
	encryptWithRevealKey
} from '../dist/esm/services/scheduled.js'

const withFields = (value, fields) => Object.assign(value, fields)
const KEY = new Uint8Array(32).fill(7)
const IV = new Uint8Array(12).fill(3)
const PLAIN = new Uint8Array([1, 2, 3])
const scheduleInput = (patch = {}) => ({
	chatId: '628222@s.whatsapp.net',
	content: { text: 'hi' },
	sendAtSeconds: 2000000000,
	nowSeconds: 1999999000,
	iv: new Uint8Array(IV),
	...patch
})

test('fix2367 control: lawful material encrypts, decrypts and envelopes', () => {
	const enc = encryptWithRevealKey(PLAIN, KEY, { iv: IV })
	assert.equal(enc.length, 31)
	assert.deepEqual([...decryptWithRevealKey(enc, KEY)], [1, 2, 3])
	const envelope = encodeScheduledMessage(scheduleInput(), KEY)
	assert.deepEqual(decodeScheduledMessage(envelope.bytes, KEY).content, { text: 'hi' })
	// Empty refusal spellings state nothing in this domain.
	assert.equal(encryptWithRevealKey(PLAIN, KEY, { iv: IV, error: '', errors: [] }).length, 31)
})

for (const [label, run, code] of [
	['plaintext with an error field', () => encryptWithRevealKey(withFields(new Uint8Array(PLAIN), { error: 'read failed' }), KEY, { iv: IV }), 'scheduled/invalid-input'],
	['plaintext with errors', () => encryptWithRevealKey(withFields(new Uint8Array(PLAIN), { errors: ['read failed'] }), KEY, { iv: IV }), 'scheduled/invalid-input'],
	['reveal key with an error field (encrypt)', () => encryptWithRevealKey(PLAIN, withFields(new Uint8Array(KEY), { error: 'read failed' }), { iv: IV }), 'scheduled/reveal-key-invalid'],
	['options with acknowledged false', () => encryptWithRevealKey(PLAIN, KEY, { iv: IV, acknowledged: false }), 'scheduled/invalid-input'],
	['IV with an error field', () => encryptWithRevealKey(PLAIN, KEY, { iv: withFields(new Uint8Array(IV), { error: 'read failed' }) }), 'scheduled/reveal-iv-invalid'],
	[
		'payload with an error field (decrypt)',
		() => decryptWithRevealKey(withFields(encryptWithRevealKey(PLAIN, KEY, { iv: IV }), { error: 'read failed' }), KEY),
		'scheduled/reveal-decrypt-failed'
	],
	[
		'reveal key with acknowledged false (decrypt)',
		() => decryptWithRevealKey(encryptWithRevealKey(PLAIN, KEY, { iv: IV }), withFields(new Uint8Array(KEY), { acknowledged: false })),
		'scheduled/reveal-key-invalid'
	],
	['encode input with an error field', () => encodeScheduledMessage(scheduleInput({ error: 'read failed' }), KEY), 'scheduled/invalid-input'],
	['encode reveal key with an error field', () => encodeScheduledMessage(scheduleInput(), withFields(new Uint8Array(KEY), { error: 'read failed' })), 'scheduled/reveal-key-invalid'],
	['encode IV with an error field', () => encodeScheduledMessage(scheduleInput({ iv: withFields(new Uint8Array(IV), { error: 'read failed' }) }), KEY), 'scheduled/reveal-iv-invalid'],
	[
		'envelope bytes with an error field',
		() => decodeScheduledMessage(withFields(encodeScheduledMessage(scheduleInput(), KEY).bytes, { error: 'read failed' }), KEY),
		'scheduled/invalid-envelope'
	],
	[
		'decode reveal key with an error field',
		() => decodeScheduledMessage(encodeScheduledMessage(scheduleInput(), KEY).bytes, withFields(new Uint8Array(KEY), { error: 'read failed' })),
		'scheduled/reveal-key-invalid'
	]
]) {
	test(`fix2367: ${label} refuses ${code}`, () => {
		assert.throws(run, (err) => err.code === code)
	})
}

test('fix2367: plaintext with a throwing error accessor refuses invalid-input', () => {
	const plain = new Uint8Array(PLAIN)
	Object.defineProperty(plain, 'error', {
		get() {
			throw new Error('unreadable')
		}
	})
	assert.throws(() => encryptWithRevealKey(plain, KEY, { iv: IV }), (err) => err.code === 'scheduled/invalid-input')
})

test('fix2367 contrast: error-only plaintext refuses invalid-input', () => {
	assert.throws(() => encryptWithRevealKey({ error: 'read failed' }, KEY, { iv: IV }), (err) => err.code === 'scheduled/invalid-input')
})
