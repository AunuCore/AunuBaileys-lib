// fix2359 (HB-1063 addendum 10): a lawful ownJids array
// carrying the definitive failure fields still produced a
// primary verdict for a PDO response, although the identity
// read stated failure. It now takes the
// pdo-resend/invalid-input verdict a malformed ownJids
// already took. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { isPdoResponseFromPrimary } from '../dist/esm/services/pdo-resend.js'

const withFields = (value, fields) => Object.assign(value, fields)
const PRIMARY = '628111@s.whatsapp.net'
const makeOwnJids = () => [PRIMARY, '999111@lid']
const expectInvalidInput = (run) =>
	assert.throws(run, (error) => error?.code === 'pdo-resend/invalid-input')

test('fix2359 control: a lawful ownJids array proves the primary', () => {
	assert.equal(isPdoResponseFromPrimary(PRIMARY, makeOwnJids()), true)
	assert.equal(isPdoResponseFromPrimary('628111:2@s.whatsapp.net', makeOwnJids()), false)
})

for (const [label, fields] of [
	['an error field', { error: 'identity read failed' }],
	['acknowledged false', { acknowledged: false }],
	['a non-empty errors field', { errors: ['identity read failed'] }]
]) {
	test(`fix2359: ownJids with ${label} is refused`, () => {
		expectInvalidInput(() => isPdoResponseFromPrimary(PRIMARY, withFields(makeOwnJids(), fields)))
	})
}

test('fix2359 contrast: an error-only ownJids is refused', () => {
	expectInvalidInput(() => isPdoResponseFromPrimary(PRIMARY, { error: 'identity read failed' }))
})

test('fix2359 legacy: empty failure spellings on ownJids still prove the primary', () => {
	for (const fields of [{ error: 0 }, { error: [] }, { error: '' }, { errors: [] }]) {
		assert.equal(isPdoResponseFromPrimary(PRIMARY, withFields(makeOwnJids(), fields)), true)
	}
})
