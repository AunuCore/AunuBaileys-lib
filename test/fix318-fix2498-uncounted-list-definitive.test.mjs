// fix2498 (HB-1049 addendum 5): a lawful uncounted
// associated list carrying the definitive failure fields
// at the input, entries, entry, key, parent or byte
// layers still encoded into a relay proto although the
// read was stated failed. Each layer now refuses
// content/invalid-uncounted-list. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildMessageProto, buildUnCountedAssociatedMessageList } from '../dist/esm/services/message-proto.js'

const KEY = { chat: '628222@s.whatsapp.net', id: 'CHILD1', fromMe: true }
const entry = (extra = {}) => ({
	key: { ...KEY },
	messageBytes: buildMessageProto({ text: 'satu' }),
	messageSecret: new Uint8Array(32).fill(3),
	...extra
})
const list = (extra = {}) => ({ entries: [entry()], ...extra })
const withFields = (bytes, fields) => Object.assign(new Uint8Array(bytes), fields)

test('fix2498 control: lawful list encodes, empty spellings stay non-definitive', () => {
	assert.ok(buildUnCountedAssociatedMessageList(list()).length > 0)
	assert.ok(buildUnCountedAssociatedMessageList({ ...list(), error: '', errors: [], acknowledged: true }).length > 0)
})

for (const [label, build] of [
	['input with an error field', () => buildUnCountedAssociatedMessageList(list({ error: 'read failed' }))],
	['entries array with an error field', () => buildUnCountedAssociatedMessageList({ entries: Object.assign([entry()], { error: 'read failed' }) })],
	['entry with acknowledged false', () => buildUnCountedAssociatedMessageList({ entries: [entry({ acknowledged: false })] })],
	['entry key with an error field', () => buildUnCountedAssociatedMessageList({ entries: [entry({ key: { ...KEY, error: 'read failed' } })] })],
	['parent message with errors', () => buildUnCountedAssociatedMessageList(list({ parentMessage: { ...KEY, errors: ['read failed'] } }))],
	['messageBytes with an error field', () => buildUnCountedAssociatedMessageList({ entries: [entry({ messageBytes: withFields(buildMessageProto({ text: 'satu' }), { error: 'read failed' }) })] })],
	['messageSecret with an error field', () => buildUnCountedAssociatedMessageList({ entries: [entry({ messageSecret: withFields(new Uint8Array(32).fill(3), { error: 'read failed' }) })] })]
]) {
	test(`fix2498: ${label} refuses content/invalid-uncounted-list`, () => {
		assert.throws(build, (err) => err.code === 'content/invalid-uncounted-list')
	})
}

test('fix2498 contrast: error-only input refuses content/invalid-uncounted-list', () => {
	assert.throws(() => buildUnCountedAssociatedMessageList({ error: 'read failed' }), (err) => err.code === 'content/invalid-uncounted-list')
})
