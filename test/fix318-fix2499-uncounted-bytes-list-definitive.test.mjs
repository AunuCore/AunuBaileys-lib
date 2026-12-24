// fix2499 (HB-1049 addendum 6): the bytes-list variant
// of the uncounted associated list, and the key record
// uncountedEntryFromContent accepts, still encoded when
// lawful material carried the definitive failure fields
// although the read was stated failed. Each layer now
// refuses content/invalid-uncounted-list. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildMessageProto, buildUnCountedAssociatedMessageBytesList, uncountedEntryFromContent } from '../dist/esm/services/message-proto.js'

const KEY = { chat: '628222@s.whatsapp.net', id: 'CHILD1', fromMe: true }
const bytesList = (extra = {}) => ({ messageBytesList: [buildMessageProto({ text: 'satu' })], parentMessage: { ...KEY }, ...extra })
const withFields = (bytes, fields) => Object.assign(new Uint8Array(bytes), fields)

test('fix2499 control: lawful bytes list and entry build, empty spellings stay non-definitive', () => {
	assert.ok(buildUnCountedAssociatedMessageBytesList(bytesList()).length > 0)
	assert.ok(buildUnCountedAssociatedMessageBytesList({ ...bytesList(), error: '', errors: [], acknowledged: true }).length > 0)
	assert.equal(uncountedEntryFromContent({ ...KEY }, { text: 'halo' }).key.id, 'CHILD1')
})

for (const [label, build] of [
	['input with an error field', () => buildUnCountedAssociatedMessageBytesList(bytesList({ error: 'read failed' }))],
	['messageBytesList array with acknowledged false', () => buildUnCountedAssociatedMessageBytesList(bytesList({ messageBytesList: Object.assign([buildMessageProto({ text: 'satu' })], { acknowledged: false }) }))],
	['entry bytes with an error field', () => buildUnCountedAssociatedMessageBytesList(bytesList({ messageBytesList: [withFields(buildMessageProto({ text: 'satu' }), { error: 'read failed' })] }))],
	['parent message with an error field', () => buildUnCountedAssociatedMessageBytesList(bytesList({ parentMessage: { ...KEY, error: 'read failed' } }))],
	['uncountedEntryFromContent key with an error field', () => uncountedEntryFromContent({ ...KEY, error: 'read failed' }, { text: 'halo' })],
	['uncountedEntryFromContent key with errors', () => uncountedEntryFromContent({ ...KEY, errors: ['read failed'] }, { text: 'halo' })]
]) {
	test(`fix2499: ${label} refuses content/invalid-uncounted-list`, () => {
		assert.throws(build, (err) => err.code === 'content/invalid-uncounted-list')
	})
}

test('fix2499 contrast: error-only input refuses content/invalid-uncounted-list', () => {
	assert.throws(() => buildUnCountedAssociatedMessageBytesList({ error: 'read failed' }), (err) => err.code === 'content/invalid-uncounted-list')
})
