// fix2422 (HB-1038 addendum 22): a lawful msmsg parse
// input or decrypted plaintext carrying the definitive
// failure fields was still parsed into bot text, although
// the material stated failure. Each carrier now takes the
// verdict malformed material already takes at its site.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { decodeDecryptedMsmsgMessage, encryptMsmsgBotMessage, parseMsmsgBotMessage } from '../dist/esm/services/meta-ai.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'

const FIELD_VARIANTS = [
	['an error field', { error: 'read failed' }],
	['acknowledged false', { acknowledged: false }],
	['a non-empty errors field', { errors: ['read failed'] }]
]
const LEGACY_VARIANTS = [{ error: 0 }, { error: [] }, { error: '' }, { errors: [] }]
const withFields = (value, fields) => Object.assign(value, fields)
const expectCode = (code, run) => assert.throws(run, (error) => error?.code === code)

const TARGET = '628111@s.whatsapp.net'
const makeSecret = () => new Uint8Array(32).fill(9)
const makePlaintext = () => buildMessageProto({ text: 'halo bot' })
const makeInput = () => ({
	encrypted: encryptMsmsgBotMessage({
		plaintext: makePlaintext(),
		secret: makeSecret(),
		iv: new Uint8Array(12).fill(3),
		messageId: 'B1',
		targetJid: TARGET
	}),
	secret: makeSecret(),
	messageIdCandidates: ['B1'],
	targetJidCandidates: [TARGET]
})

test('fix2422 control: a lawful msmsg body parses to bot text', () => {
	assert.equal(parseMsmsgBotMessage(makeInput()).text, 'halo bot')
	assert.equal(decodeDecryptedMsmsgMessage(makePlaintext()).content.text, 'halo bot')
})

for (const [label, fields] of FIELD_VARIANTS) {
	test(`fix2422: a parse input with ${label} is refused`, () => {
		expectCode('meta-ai/invalid-input', () => parseMsmsgBotMessage(withFields(makeInput(), fields)))
	})

	test(`fix2422: a decrypted plaintext with ${label} is refused`, () => {
		expectCode('meta-ai/invalid-plaintext', () => decodeDecryptedMsmsgMessage(withFields(makePlaintext(), fields)))
	})
}

test('fix2422 contrast: an error-only plaintext is refused', () => {
	expectCode('meta-ai/invalid-plaintext', () => decodeDecryptedMsmsgMessage({ error: 'plaintext read failed' }))
})

test('fix2422 legacy: empty failure spellings still parse and decode', () => {
	for (const fields of LEGACY_VARIANTS) {
		assert.equal(parseMsmsgBotMessage(withFields(makeInput(), fields)).text, 'halo bot')
		assert.equal(decodeDecryptedMsmsgMessage(withFields(makePlaintext(), fields)).content.text, 'halo bot')
	}
})

test('fix2422 no-data: an unreadable error field does not judge the plaintext', () => {
	const plaintext = makePlaintext()
	Object.defineProperty(plaintext, 'error', {
		get() {
			throw new Error('unreadable')
		}
	})
	assert.equal(decodeDecryptedMsmsgMessage(plaintext).content.text, 'halo bot')
})
