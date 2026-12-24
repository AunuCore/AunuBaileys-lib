// fix2377 (HB-513 addendum 7): lawful payload bytes carrying
// a definitive field still decoded, read as fields and
// written through the writer. They now take the proto
// verdicts of their own paths.

import assert from 'node:assert/strict'
import test from 'node:test'

import { decodeClientPayload, encodeClientPayload, ProtoWriter, readProtoFields } from '../dist/esm/kernel/session/proto.js'

const refusedBytes = (value, field = 'error', fieldValue = 'read failed') => {
	const answer = Buffer.from(value)
	answer[field] = fieldValue
	return answer
}
const payloadBytes = () => encodeClientPayload({ username: 628111000001, passive: true, pushName: 'Rig' })

test('fix2377: decodeClientPayload with definitive bytes refuses bad-protobuf', () => {
	assert.equal(decodeClientPayload(payloadBytes()).username, 628111000001)
	assert.throws(() => decodeClientPayload(refusedBytes(payloadBytes())), (err) => err.code === 'session/bad-protobuf')
	assert.throws(
		() => decodeClientPayload(refusedBytes(payloadBytes(), 'acknowledged', false)),
		(err) => err.code === 'session/bad-protobuf'
	)
})

test('fix2377: readProtoFields with definitive bytes refuses bad-protobuf', () => {
	assert.ok(readProtoFields(payloadBytes()).length > 0)
	assert.throws(() => readProtoFields(refusedBytes(payloadBytes())), (err) => err.code === 'session/bad-protobuf')
})

test('fix2377: ProtoWriter.bytesField with definitive bytes refuses bad-protobuf-value', () => {
	assert.ok(new ProtoWriter().bytesField(1, Buffer.from('abc')).finish().length > 0)
	assert.throws(
		() => new ProtoWriter().bytesField(1, refusedBytes(Buffer.from('abc'))),
		(err) => err.code === 'session/bad-protobuf-value'
	)
})

test('fix2377 control: legacy no-data fields stay lawful in this domain', () => {
	const empty = Buffer.from(payloadBytes())
	empty.error = 0
	assert.equal(decodeClientPayload(empty).username, 628111000001)
})

test('fix2377 contrast: error-only payload keeps bad-protobuf', () => {
	assert.throws(() => decodeClientPayload({ error: 'read failed' }), (err) => err.code === 'session/bad-protobuf')
})
