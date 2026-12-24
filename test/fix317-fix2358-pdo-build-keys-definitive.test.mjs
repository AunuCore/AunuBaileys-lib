// fix2358 (HB-1063 addendum 9): a lawful PDO resend key
// enumeration input, ownJids array or resolveAltJid
// function carrying the definitive failure fields still
// enumerated keys, although the material stated failure.
// Each carrier now takes the pdo-resend/invalid-input
// verdict an error-only input already took. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildPdoResendKeys } from '../dist/esm/services/pdo-resend.js'

const withFields = (value, fields) => Object.assign(value, fields)
const makeInput = () => ({
	targetId: 'M1',
	targetRemoteJid: '628222@s.whatsapp.net',
	targetParticipant: '628111@s.whatsapp.net',
	ownJids: ['628111@s.whatsapp.net'],
	resolveAltJid: (jid) => (jid === '628222@s.whatsapp.net' ? '999222@lid' : undefined)
})
const expectInvalidInput = (run) =>
	assert.throws(run, (error) => error?.code === 'pdo-resend/invalid-input')

test('fix2358 control: a lawful enumeration input enumerates four keys', () => {
	const keys = buildPdoResendKeys(makeInput())
	assert.equal(keys.length, 4)
	assert.equal(keys[0].fromMe, true)
})

for (const [label, mutate] of [
	['input with an error field', (input) => withFields(input, { error: 'enumeration failed' })],
	['input with acknowledged false', (input) => withFields(input, { acknowledged: false })],
	['input with a non-empty errors field', (input) => withFields(input, { errors: ['enumeration failed'] })],
	['ownJids with an error field', (input) => withFields(input.ownJids, { error: 'identity read failed' })],
	['ownJids with acknowledged false', (input) => withFields(input.ownJids, { acknowledged: false })],
	['resolveAltJid with an error field', (input) => withFields(input.resolveAltJid, { error: 'resolver failed' })],
	['resolveAltJid with acknowledged false', (input) => withFields(input.resolveAltJid, { acknowledged: false })]
]) {
	test(`fix2358: ${label} is refused`, () => {
		const input = makeInput()
		mutate(input)
		expectInvalidInput(() => buildPdoResendKeys(input))
	})
}

test('fix2358 contrast: an error-only input is refused', () => {
	expectInvalidInput(() => buildPdoResendKeys({ error: 'enumeration failed' }))
})

test('fix2358 legacy: empty failure spellings on the input still enumerate', () => {
	for (const fields of [{ error: 0 }, { error: [] }, { error: '' }, { errors: [] }, { acknowledged: true }]) {
		assert.equal(buildPdoResendKeys(withFields(makeInput(), fields)).length, 4)
	}
})
