// fix2421 (HB-1038 addendum 21): a lawful msmsg decrypt
// input, secret, encrypted body or candidate list carrying
// the definitive failure fields was still decrypted,
// although the material stated failure. Each carrier now
// takes the verdict malformed material already takes at
// its site. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { decryptMsmsgBotMessage, deriveBotMessageKey, encryptMsmsgBotMessage } from '../dist/esm/services/meta-ai.js'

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
const makeEncrypted = () =>
	encryptMsmsgBotMessage({
		plaintext: new TextEncoder().encode('halo bot'),
		secret: makeSecret(),
		iv: new Uint8Array(12).fill(3),
		messageId: 'B1',
		targetJid: TARGET
	})
const makeInput = () => ({
	encrypted: makeEncrypted(),
	secret: makeSecret(),
	messageIdCandidates: ['B1'],
	targetJidCandidates: [TARGET]
})
const assertDecrypts = (input) => {
	const result = decryptMsmsgBotMessage(input)
	assert.equal(new TextDecoder().decode(result.plaintext), 'halo bot')
	assert.equal(result.messageId, 'B1')
}

test('fix2421 control: a lawful msmsg body decrypts', () => {
	assertDecrypts(makeInput())
	assert.equal(deriveBotMessageKey(makeSecret(), 'B1').length, 32)
})

for (const [label, fields] of FIELD_VARIANTS) {
	test(`fix2421: a decrypt input with ${label} is refused`, () => {
		expectCode('meta-ai/invalid-input', () => decryptMsmsgBotMessage(withFields(makeInput(), fields)))
	})

	test(`fix2421: a secret with ${label} is refused`, () => {
		const input = makeInput()
		input.secret = withFields(makeSecret(), fields)
		expectCode('meta-ai/invalid-secret', () => decryptMsmsgBotMessage(input))
		expectCode('meta-ai/invalid-secret', () => deriveBotMessageKey(withFields(makeSecret(), fields), 'B1'))
	})

	test(`fix2421: an encrypted body with ${label} is refused`, () => {
		const input = makeInput()
		input.encrypted = withFields(makeEncrypted(), fields)
		expectCode('meta-ai/payload-too-short', () => decryptMsmsgBotMessage(input))
	})

	test(`fix2421: message id candidates with ${label} are refused`, () => {
		const input = makeInput()
		input.messageIdCandidates = withFields(['B1'], fields)
		expectCode('meta-ai/invalid-input', () => decryptMsmsgBotMessage(input))
	})

	test(`fix2421: target JID candidates with ${label} are refused`, () => {
		const input = makeInput()
		input.targetJidCandidates = withFields([TARGET], fields)
		expectCode('meta-ai/invalid-input', () => decryptMsmsgBotMessage(input))
	})
}

test('fix2421 contrast: an error-only secret is refused', () => {
	expectCode('meta-ai/invalid-secret', () => deriveBotMessageKey({ error: 'secret read failed' }, 'B1'))
})

test('fix2421 legacy: empty failure spellings still decrypt', () => {
	for (const fields of LEGACY_VARIANTS) {
		const input = withFields(makeInput(), fields)
		input.secret = withFields(makeSecret(), fields)
		input.encrypted = withFields(makeEncrypted(), fields)
		input.messageIdCandidates = withFields(['B1'], fields)
		input.targetJidCandidates = withFields([TARGET], fields)
		assertDecrypts(input)
	}
})

test('fix2421 no-data: an unreadable error field does not judge the input', () => {
	const input = makeInput()
	Object.defineProperty(input, 'error', {
		get() {
			throw new Error('unreadable')
		}
	})
	assertDecrypts(input)
})
