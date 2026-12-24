// fix2423 (HB-990 addendum 1): lawful history-sync
// document bytes or a lawful history key carrying the
// definitive failure fields were still decoded and
// converted, although the material stated failure. Each
// carrier now takes the invalid-history-sync verdict
// malformed material already takes there. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { decodeHistorySync, historyKeyToMessageKey } from '../dist/esm/services/history-proto.js'

const FIELD_VARIANTS = [
	['an error field', { error: 'read failed' }],
	['acknowledged false', { acknowledged: false }],
	['a non-empty errors field', { errors: ['read failed'] }]
]
const LEGACY_VARIANTS = [{ error: 0 }, { error: [] }, { error: '' }, { errors: [] }]
const withFields = (value, fields) => Object.assign(value, fields)
const expectCode = (code, run) => assert.throws(run, (error) => error?.code === code)

const CHAT = '628222@s.whatsapp.net'
const makeBytes = () => new Uint8Array([8, 3])
const makeKey = () => ({ remoteJid: CHAT, id: 'H1' })

test('fix2423 control: a lawful history document and key decode', () => {
	const document = decodeHistorySync(makeBytes())
	assert.equal(document.syncType, 3)
	assert.equal(document.conversations.length, 0)
	assert.deepEqual(historyKeyToMessageKey(makeKey()), { chat: CHAT, id: 'H1' })
})

for (const [label, fields] of FIELD_VARIANTS) {
	test(`fix2423: document bytes with ${label} are refused`, () => {
		expectCode('content/invalid-history-sync', () => decodeHistorySync(withFields(makeBytes(), fields)))
	})

	test(`fix2423: a history key with ${label} is refused`, () => {
		expectCode('content/invalid-history-sync', () => historyKeyToMessageKey(withFields(makeKey(), fields)))
	})
}

test('fix2423 contrast: error-only bytes and key are refused', () => {
	expectCode('content/invalid-history-sync', () => decodeHistorySync({ error: 'history read failed' }))
	expectCode('content/invalid-history-sync', () => historyKeyToMessageKey({ error: 'key read failed' }))
})

test('fix2423 legacy: empty failure spellings still decode', () => {
	for (const fields of LEGACY_VARIANTS) {
		assert.equal(decodeHistorySync(withFields(makeBytes(), fields)).syncType, 3)
		assert.deepEqual(historyKeyToMessageKey(withFields(makeKey(), fields)), { chat: CHAT, id: 'H1' })
	}
})

test('fix2423 no-data: an unreadable error field does not judge the bytes', () => {
	// Amended batch 3.1.7 (suite koordinator): the history
	// predicate itself stays no-data on a throwing getter,
	// but the bytes then enter readProtoFields, whose
	// fix2377 gate refuses an accessor that throws with
	// the structured bad-protobuf verdict. The proto
	// domain is fail-closed there, so the decode refuses
	// structurally instead of decoding.
	const bytes = makeBytes()
	Object.defineProperty(bytes, 'error', {
		get() {
			throw new Error('unreadable')
		}
	})
	expectCode('session/bad-protobuf', () => decodeHistorySync(bytes))
})
