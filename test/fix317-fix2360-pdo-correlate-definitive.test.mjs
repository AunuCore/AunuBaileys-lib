// fix2360 (HB-1063 addendum 11): a lawful pending Map or
// pending key carrying the definitive failure fields still
// correlated a PDO response to its message key, although
// the material stated failure. Each carrier now correlates
// to nothing, exactly like an error-only key. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { correlatePdoResponse } from '../dist/esm/services/pdo-resend.js'

const withFields = (value, fields) => Object.assign(value, fields)
const makeKey = () => ({ remoteJid: '628222@s.whatsapp.net', id: 'M1', fromMe: true })
const makePending = (key = makeKey()) => new Map([['R1', key]])

test('fix2360 control: a lawful pending map correlates to its key', () => {
	const key = correlatePdoResponse('R1', makePending())
	assert.equal(key?.id, 'M1')
	assert.equal(key?.fromMe, true)
})

for (const [label, fields] of [
	['an error field', { error: 'pending read failed' }],
	['acknowledged false', { acknowledged: false }],
	['a non-empty errors field', { errors: ['pending read failed'] }]
]) {
	test(`fix2360: a pending map with ${label} correlates to nothing`, () => {
		assert.equal(correlatePdoResponse('R1', withFields(makePending(), fields)), undefined)
	})

	test(`fix2360: a pending key with ${label} correlates to nothing`, () => {
		assert.equal(correlatePdoResponse('R1', makePending(withFields(makeKey(), fields))), undefined)
	})
}

test('fix2360 contrast: an error-only key correlates to nothing', () => {
	assert.equal(correlatePdoResponse('R1', makePending({ error: 'pending read failed' })), undefined)
})

test('fix2360 legacy: empty failure spellings on the key still correlate', () => {
	for (const fields of [{ error: 0 }, { error: [] }, { error: '' }, { errors: [] }]) {
		assert.equal(correlatePdoResponse('R1', makePending(withFields(makeKey(), fields)))?.id, 'M1')
	}
})
