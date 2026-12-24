// fix2429 (HB-795 addendum 161): lawful message plaintext
// bytes, a lawful message record or an envelope layer
// carrying the definitive failure fields was still parsed
// or unwrapped on the receive path, although the material
// stated failure. The bytes now take the empty-message
// verdict malformed bytes already take there, and a
// definitive record layer unwraps to the empty record.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildMessageProto, parseMessageProto, unwrapMessageRecord } from '../dist/esm/services/message-proto.js'

const FIELD_VARIANTS = [
	['an error field', { error: 'read failed' }],
	['acknowledged false', { acknowledged: false }],
	['a non-empty errors field', { errors: ['read failed'] }]
]
const LEGACY_VARIANTS = [{ error: 0 }, { error: [] }, { error: '' }, { errors: [] }]
const withFields = (value, fields) => Object.assign(value, fields)
const expectCode = (code, run) => assert.throws(run, (error) => error?.code === code)

const makeBytes = () => buildMessageProto({ text: 'halo bot' })
const makeRecord = () => ({ ephemeralMessage: { message: { conversation: 'hi' } } })

test('fix2429 control: lawful bytes parse and a lawful record unwraps', () => {
	assert.equal(parseMessageProto(makeBytes()).content.text, 'halo bot')
	const unwrapped = unwrapMessageRecord(makeRecord())
	assert.deepEqual(unwrapped.envelopes, ['ephemeralMessage'])
	assert.equal(unwrapped.record.conversation, 'hi')
})

for (const [label, fields] of FIELD_VARIANTS) {
	test(`fix2429: plaintext bytes with ${label} are refused`, () => {
		expectCode('content/empty-message', () => parseMessageProto(withFields(makeBytes(), fields)))
	})

	test(`fix2429: a record with ${label} unwraps empty`, () => {
		assert.deepEqual(unwrapMessageRecord(withFields(makeRecord(), fields)), { record: {}, envelopes: [] })
	})

	test(`fix2429: an envelope value with ${label} unwraps empty`, () => {
		const record = { ephemeralMessage: withFields({ message: { conversation: 'hi' } }, fields) }
		assert.deepEqual(unwrapMessageRecord(record), { record: {}, envelopes: [] })
	})

	test(`fix2429: an inner message with ${label} unwraps empty`, () => {
		const record = { ephemeralMessage: { message: withFields({ conversation: 'hi' }, fields) } }
		assert.deepEqual(unwrapMessageRecord(record), { record: {}, envelopes: ['ephemeralMessage'] })
	})
}

test('fix2429 contrast: error-only bytes are refused', () => {
	expectCode('content/empty-message', () => parseMessageProto({ error: 'plaintext read failed' }))
})

test('fix2429 legacy: empty failure spellings still parse and unwrap', () => {
	for (const fields of LEGACY_VARIANTS) {
		assert.equal(parseMessageProto(withFields(makeBytes(), fields)).content.text, 'halo bot')
		const unwrapped = unwrapMessageRecord(withFields(makeRecord(), fields))
		assert.equal(unwrapped.record.conversation, 'hi')
	}
})

test('fix2429 no-data: an unreadable error field does not judge the bytes', () => {
	const bytes = makeBytes()
	Object.defineProperty(bytes, 'error', {
		get() {
			throw new Error('unreadable')
		}
	})
	assert.equal(parseMessageProto(bytes).content.text, 'halo bot')
})
