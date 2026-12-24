// fix2362 (HB-1063 addendum 13): a lawful unrecoverable
// verdict or its nested key carrying the definitive
// failure fields still built a messages.unrecoverable
// event, although the material stated failure. Each
// carrier now takes the pdo-resend/invalid-input verdict
// an error-only verdict already took. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildPdoUnrecoverableEvent } from '../dist/esm/services/pdo-resend.js'

const withFields = (value, fields) => Object.assign(value, fields)
const makeVerdict = () => ({
	kind: 'unrecoverable',
	reason: 'empty-response',
	key: { remoteJid: '628222@s.whatsapp.net', id: 'M1', fromMe: true }
})
const expectInvalidInput = (run) =>
	assert.throws(run, (error) => error?.code === 'pdo-resend/invalid-input')

test('fix2362 control: a lawful verdict builds its event', () => {
	const event = buildPdoUnrecoverableEvent(makeVerdict(), 'R1')
	assert.equal(event.reason, 'empty-response')
	assert.equal(event.key?.id, 'M1')
	assert.equal(event.requestId, 'R1')
})

for (const [label, fields] of [
	['an error field', { error: 'verdict read failed' }],
	['acknowledged false', { acknowledged: false }],
	['a non-empty errors field', { errors: ['verdict read failed'] }]
]) {
	test(`fix2362: a verdict with ${label} is refused`, () => {
		expectInvalidInput(() => buildPdoUnrecoverableEvent(withFields(makeVerdict(), fields), 'R1'))
	})

	test(`fix2362: a nested key with ${label} is refused`, () => {
		const verdict = makeVerdict()
		verdict.key = withFields(verdict.key, fields)
		expectInvalidInput(() => buildPdoUnrecoverableEvent(verdict, 'R1'))
	})
}

test('fix2362 contrast: an error-only verdict is refused', () => {
	expectInvalidInput(() => buildPdoUnrecoverableEvent({ error: 'verdict read failed' }, 'R1'))
})

test('fix2362 legacy: empty failure spellings on the verdict still build', () => {
	for (const fields of [{ error: 0 }, { error: [] }, { error: '' }, { errors: [] }]) {
		assert.equal(buildPdoUnrecoverableEvent(withFields(makeVerdict(), fields), 'R1').key?.id, 'M1')
	}
})
