// fix1420 (HB-795 addendum 87): the group status wire was
// PARTIAL — the local flag existed but its context field
// number was unrecorded, so the byte builder refused every
// marked value. The recorded wire now encodes: ContextInfo
// field 66 on the inner message, the Message field-103
// wrapper around post shapes, the is_group_status stanza
// meta from the shared builder, and the receive-side
// unwrap/detection. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { readProtoFields } from '../dist/esm/kernel/session/proto.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import { buildOutgoing, groupStatusOf, relayOutgoing, withGroupStatus } from '../dist/esm/services/content.js'

const fieldsOf = (bytes) => readProtoFields(bytes).map((f) => f.field)
const bytesOf = (bytes, field) => readProtoFields(bytes).find((f) => f.field === field)?.bytes
const codeOf = (err) => (err && typeof err === 'object' && 'code' in err ? String(err.code) : String(err))

test('fix1420: a marked post encodes field 103 wrapping an inner message whose context carries field 66', () => {
	const bytes = buildMessageProto({ extendedText: { text: 'halo grup', groupStatus: true } })
	assert.deepEqual(fieldsOf(bytes), [103], 'the post travels in the group-status wrapper alone')

	const wrapped = readProtoFields(bytesOf(bytes, 103))
	assert.deepEqual(wrapped.map((f) => f.field), [1], 'the wrapper carries the inner message at field 1')

	const inner = readProtoFields(wrapped[0].bytes)
	assert.deepEqual(inner.map((f) => f.field), [6], 'the inner message is the extended text shape')
	const context = readProtoFields(bytesOf(wrapped[0].bytes, 6) && readProtoFields(readProtoFields(wrapped[0].bytes)[0].bytes).find((f) => f.field === 17).bytes)
	const flag = context.find((f) => f.field === 66)
	assert.equal(flag?.varint, 1n, 'ContextInfo field 66 states the group status flag')
})

test('fix1420: the wrapper round-trips through parse and relay byte-identically', () => {
	const bytes = buildMessageProto({ extendedText: { text: 'halo grup', groupStatus: true } })
	const parsed = parseMessageProto(bytes)
	assert.equal(parsed.groupStatus, true)
	assert.deepEqual(parsed.content, { extendedText: { text: 'halo grup', groupStatus: true } })
	assert.equal(groupStatusOf(parsed.content), true)
	assert.deepEqual(relayOutgoing(bytes).protoBytes, bytes, 'relay rebuilds the identical wrapper bytes')
})

test('fix1420: the shared builder attaches the is_group_status stanza meta', () => {
	const built = buildOutgoing(withGroupStatus({ extendedText: { text: 'halo grup' } }))
	assert.deepEqual(built.metaNode, { tag: 'meta', attrs: { is_group_status: 'true' }, content: [] })
	assert.deepEqual(fieldsOf(built.protoBytes), [103])

	const plain = buildOutgoing({ extendedText: { text: 'halo grup' } })
	assert.equal(plain.metaNode, undefined, 'an unmarked build carries no group-status meta')
	assert.deepEqual(fieldsOf(plain.protoBytes), [6], 'an unmarked post stays unwrapped')
})

test('fix1420: a flag-only peer message (field 66, no wrapper) still parses as group status', () => {
	const wrapped = buildMessageProto({ extendedText: { text: 'peer post', groupStatus: true } })
	const inner = readProtoFields(bytesOf(wrapped, 103))[0].bytes
	const parsed = parseMessageProto(inner)
	assert.equal(parsed.groupStatus, true, 'the context flag alone surfaces the mark')
	assert.deepEqual(parsed.content, { extendedText: { text: 'peer post', groupStatus: true } })
})

test('fix1420: malformed marks and wrappers refuse structurally, never silently', () => {
	assert.throws(
		() => buildMessageProto({ extendedText: { text: 'x', groupStatus: 'yes' } }),
		(err) => codeOf(err) === 'content/invalid-group-status'
	)
	assert.throws(
		() => buildMessageProto({ text: 'x' }, { groupStatus: 'yes' }),
		(err) => codeOf(err) === 'content/invalid-options'
	)
	// Field 103 carrying no field-1 inner message (field 2 instead).
	const emptyWrapper = new Uint8Array([0xba, 0x06, 0x03, 0x12, 0x01, 0x01])
	assert.throws(() => parseMessageProto(emptyWrapper), (err) => codeOf(err) === 'content/invalid-group-status')
})
