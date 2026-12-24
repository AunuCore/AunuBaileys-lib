// fix2375 (HB-513 addendum 5): lawful handshake material
// carrying a definitive field still encoded into a wire
// flight. The encoders now refuse bad-protobuf-value before
// writing fields.

import assert from 'node:assert/strict'
import test from 'node:test'

import { encodeClientFinish, encodeClientHello, encodeServerHello } from '../dist/esm/kernel/session/proto.js'

const refusedBytes = (value, field = 'error', fieldValue = 'read failed') => {
	const answer = Buffer.from(value)
	answer[field] = fieldValue
	return answer
}
const hello = () => ({
	ephemeral: Buffer.alloc(32, 1),
	encryptedStatic: Buffer.alloc(48, 2),
	encryptedPayload: Buffer.alloc(20, 3)
})
const finish = () => ({ encryptedStatic: Buffer.alloc(48, 2), encryptedPayload: Buffer.alloc(20, 3) })
const badValue = (err) => err.code === 'session/bad-protobuf-value'

test('fix2375: encodeClientHello with definitive ephemeral refuses', () => {
	assert.ok(encodeClientHello(Buffer.alloc(32, 1)).length > 0)
	assert.throws(() => encodeClientHello(refusedBytes(Buffer.alloc(32, 1))), badValue)
	assert.throws(() => encodeClientHello(refusedBytes(Buffer.alloc(32, 1), 'acknowledged', false)), badValue)
})

test('fix2375: encodeServerHello with definitive record or bytes refuses', () => {
	assert.ok(encodeServerHello(hello()).length > 0)
	assert.throws(() => encodeServerHello({ ...hello(), error: 'read failed' }), badValue)
	assert.throws(() => encodeServerHello({ ...hello(), ephemeral: refusedBytes(Buffer.alloc(32, 1)) }), badValue)
	assert.throws(() => encodeServerHello({ ...hello(), encryptedStatic: refusedBytes(Buffer.alloc(48, 2), 'acknowledged', false) }), badValue)
	assert.throws(() => encodeServerHello({ ...hello(), encryptedPayload: refusedBytes(Buffer.alloc(20, 3)) }), badValue)
})

test('fix2375: encodeClientFinish with definitive record or bytes refuses', () => {
	assert.ok(encodeClientFinish(finish()).length > 0)
	assert.throws(() => encodeClientFinish({ ...finish(), acknowledged: false }), badValue)
	assert.throws(() => encodeClientFinish({ ...finish(), encryptedStatic: refusedBytes(Buffer.alloc(48, 2)) }), badValue)
	assert.throws(() => encodeClientFinish({ ...finish(), encryptedPayload: refusedBytes(Buffer.alloc(20, 3), 'acknowledged', false) }), badValue)
})

test('fix2375 control: legacy no-data fields stay lawful in this domain', () => {
	assert.ok(encodeServerHello({ ...hello(), error: 0 }).length > 0)
	const ephemeral = Buffer.alloc(32, 1)
	ephemeral.error = []
	assert.ok(encodeClientHello(ephemeral).length > 0)
})

test('fix2375 contrast: error-only hello keeps bad-protobuf-value', () => {
	assert.throws(() => encodeServerHello({ error: 'read failed' }), badValue)
})
