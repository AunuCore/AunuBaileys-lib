// fix1422 (HB-1022 addendum 3): the bot-capability decode
// used 32-bit shift arithmetic for packed varints and a
// bare Number() for unpacked ones, so packed 2^32-1
// committed caps [-1], packed 2^35 committed [8], and an
// unpacked 2^63+5 committed a rounded neighbour — caps
// outside the encoder's 0..0x7fffffff domain that no
// relay could re-encode. Out-of-domain values now read
// as absent under a BigInt decode with the kernel's
// 10-byte varint cap.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { parseMessageProto } from '../dist/esm/services/message-proto.js'
import { relayOutgoing } from '../dist/esm/services/content.js'

const varintBytes = (value) => {
	let rest = BigInt(value)
	const out = []
	do {
		let byte = Number(rest & 0x7fn)
		rest >>= 7n
		if (rest > 0n) {
			byte |= 0x80
		}

		out.push(byte)
	} while (rest > 0n)

	return new Uint8Array(out)
}

const packed = (...values) => {
	const parts = values.map(varintBytes)
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
	let at = 0
	for (const part of parts) {
		out.set(part, at)
		at += part.length
	}

	return out
}

const cardWire = (capabilityBytes) => {
	const sub = new ProtoWriter().varintField(1, 2).stringField(3, 'Halo').finish()
	const context = new ProtoWriter()
		.varintField(21, 1)
		.boolField(22, true)
		.bytesField(56, new ProtoWriter().stringField(2, '0@bot').finish())
		.varintField(67, 4)
		.finish()
	const rich = new ProtoWriter().varintField(1, 1).bytesField(2, sub).bytesField(4, context).finish()
	const innerMessage = new ProtoWriter().bytesField(97, rich).finish()
	const botMetadata = new ProtoWriter().bytesField(13, capabilityBytes).finish()
	const outerContext = new ProtoWriter().bytesField(7, botMetadata).finish()
	return new ProtoWriter()
		.bytesField(104, new ProtoWriter().bytesField(1, innerMessage).finish())
		.bytesField(35, outerContext)
		.finish()
}

const packedWire = (...values) => cardWire(new ProtoWriter().bytesField(1, packed(...values)).finish())
const capsOf = (wire) => parseMessageProto(wire).content.richTagCard.caps

test('fix1422: packed values outside 0..0x7fffffff read as absent, never wrapped', () => {
	assert.deepEqual(capsOf(packedWire(4294967295n)), [], '2^32-1 must not wrap to -1')
	assert.deepEqual(capsOf(packedWire(34359738368n)), [], '2^35 must not wrap to 8')
	assert.deepEqual(capsOf(packedWire(2147483648n)), [], '2^31 is past the enum range')
	assert.deepEqual(capsOf(packedWire(6n, 4294967295n, 7n)), [6, 7], 'in-domain neighbours survive')
})

test('fix1422: unpacked values outside the domain read as absent, never rounded', () => {
	const huge = cardWire(new ProtoWriter().varintField(1, 9223372036854775813n).finish())
	assert.deepEqual(capsOf(huge), [], '2^63+5 must not round to a safe-looking neighbour')
	const mixed = cardWire(new ProtoWriter().varintField(1, 6n).varintField(1, 4294967295n).varintField(1, 7n).finish())
	assert.deepEqual(capsOf(mixed), [6, 7])
})

test('fix1422: a truncated or overlong packed varint names no capability', () => {
	const truncated = cardWire(new ProtoWriter().bytesField(1, new Uint8Array([6, 0x80])).finish())
	assert.deepEqual(capsOf(truncated), [6], 'the partial tail value is not pushed')
	const overlong = cardWire(new ProtoWriter().bytesField(1, new Uint8Array([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01])).finish())
	assert.deepEqual(capsOf(overlong), [], 'an 11-byte packed varint exceeds the kernel cap')
})

test('fix1422 control: in-domain caps parse and relay whole', () => {
	assert.deepEqual(capsOf(packedWire(6n, 7n)), [6, 7])
	assert.deepEqual(capsOf(packedWire(2147483647n)), [2147483647], 'the domain ceiling itself stands')
	const wire = packedWire(6n, 4294967295n, 7n)
	assert.deepEqual(capsOf(relayOutgoing(wire).protoBytes), [6, 7], 'the degraded record relays')
})
