// fix2361 (HB-1063 addendum 12): a lawful PDO response
// classification input or payload bytes carrying the
// definitive failure fields was still accepted as a
// recovered response, although the material stated
// failure. The input now takes the pdo-resend/invalid-input
// verdict a malformed input takes, and the payload the
// unrecoverable/decode-failed verdict an error-only payload
// already took. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { classifyPdoResponse } from '../dist/esm/services/pdo-resend.js'

const withFields = (value, fields) => Object.assign(value, fields)
const makeInput = () => ({
	responseFrom: '628111@s.whatsapp.net',
	ownJids: ['628111@s.whatsapp.net'],
	requestId: 'R1',
	pending: new Map([['R1', { remoteJid: '628222@s.whatsapp.net', id: 'M1', fromMe: true }]]),
	payloadBytes: new Uint8Array([1, 2, 3])
})

test('fix2361 control: a lawful response is accepted with its payload', () => {
	const verdict = classifyPdoResponse(makeInput())
	assert.equal(verdict.kind, 'accepted')
	assert.equal(verdict.payloadBytes.length, 3)
})

for (const [label, fields] of [
	['an error field', { error: 'response read failed' }],
	['acknowledged false', { acknowledged: false }],
	['a non-empty errors field', { errors: ['response read failed'] }]
]) {
	test(`fix2361: an input with ${label} is refused`, () => {
		assert.throws(
			() => classifyPdoResponse(withFields(makeInput(), fields)),
			(error) => error?.code === 'pdo-resend/invalid-input'
		)
	})

	test(`fix2361: payload bytes with ${label} are unrecoverable`, () => {
		const input = makeInput()
		input.payloadBytes = withFields(new Uint8Array([1, 2, 3]), fields)
		const verdict = classifyPdoResponse(input)
		assert.equal(verdict.kind, 'unrecoverable')
		assert.equal(verdict.reason, 'decode-failed')
		assert.equal(verdict.key?.id, 'M1')
	})
}

test('fix2361 contrast: an error-only payload is unrecoverable', () => {
	const input = makeInput()
	input.payloadBytes = { error: 'response read failed' }
	const verdict = classifyPdoResponse(input)
	assert.equal(verdict.kind, 'unrecoverable')
	assert.equal(verdict.reason, 'decode-failed')
})

test('fix2361 legacy: empty failure spellings on the payload still accept', () => {
	for (const fields of [{ error: 0 }, { error: [] }, { error: '' }, { errors: [] }]) {
		const input = makeInput()
		input.payloadBytes = withFields(new Uint8Array([1, 2, 3]), fields)
		assert.equal(classifyPdoResponse(input).kind, 'accepted')
	}
})
