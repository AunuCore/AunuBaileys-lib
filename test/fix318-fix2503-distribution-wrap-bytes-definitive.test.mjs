// fix2503 (HB-1057 addendum 13): lawful sender-key
// distribution bytes and own-device copy proto bytes
// carrying the definitive failure fields still encoded
// into a send proto although the byte read was stated
// failed. Both now refuse content/invalid-bytes.
// Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildMessageProto, buildSenderKeyDistributionProto, wrapDeviceSentMessageBytes } from '../dist/esm/services/message-proto.js'

const GROUP = '120363001@g.us'
const CHAT = '628222@s.whatsapp.net'
const withFields = (bytes, fields) => Object.assign(new Uint8Array(bytes), fields)

test('fix2503 control: lawful distribution and wrapped copy encode', () => {
	assert.ok(buildSenderKeyDistributionProto(GROUP, new Uint8Array([7, 7, 7])).length > 0)
	assert.ok(buildSenderKeyDistributionProto(GROUP, withFields(new Uint8Array([7, 7, 7]), { error: '', errors: [], acknowledged: true })).length > 0)
	assert.ok(wrapDeviceSentMessageBytes(buildMessageProto({ text: 'halo' }), CHAT).length > 0)
})

for (const [label, build] of [
	['distribution bytes with an error field', () => buildSenderKeyDistributionProto(GROUP, withFields(new Uint8Array([7, 7, 7]), { error: 'read failed' }))],
	['distribution bytes with acknowledged false', () => buildSenderKeyDistributionProto(GROUP, withFields(new Uint8Array([7, 7, 7]), { acknowledged: false }))],
	['wrapped proto bytes with errors', () => wrapDeviceSentMessageBytes(withFields(buildMessageProto({ text: 'halo' }), { errors: ['read failed'] }), CHAT)]
]) {
	test(`fix2503: ${label} refuses content/invalid-bytes`, () => {
		assert.throws(build, (err) => err.code === 'content/invalid-bytes')
	})
}

test('fix2503 contrast: error-only distribution refuses content/invalid-bytes', () => {
	assert.throws(() => buildSenderKeyDistributionProto(GROUP, { error: 'read failed' }), (err) => err.code === 'content/invalid-bytes')
})
