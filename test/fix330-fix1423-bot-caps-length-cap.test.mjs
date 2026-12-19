// fix1423 (HB-982 addendum 182): the parsed bot caps
// list carried no length cap, so one packed field
// materialised thousands to millions of entries in the
// committed record (invariant A). The parse now stops
// at the encoder's 64-entry cap.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { parseMessageProto } from '../dist/esm/services/message-proto.js'
import { relayOutgoing } from '../dist/esm/services/content.js'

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

const capsOf = (wire) => parseMessageProto(wire).content.richTagCard.caps

test('fix1423: a packed field past the cap commits at most 64 caps', () => {
	const wire = cardWire(new ProtoWriter().bytesField(1, new Uint8Array(5000)).finish())
	assert.equal(capsOf(wire).length, 64, '5000 packed zeros stop at the encoder cap')
})

test('fix1423: the first 64 caps win, in wire order', () => {
	const values = new Uint8Array(100)
	for (let i = 0; i < 100; i++) {
		values[i] = i + 1
	}

	const caps = capsOf(cardWire(new ProtoWriter().bytesField(1, values).finish()))
	assert.equal(caps.length, 64)
	assert.equal(caps[0], 1)
	assert.equal(caps[63], 64)
})

test('fix1423: unpacked entries past the cap stop at 64 too', () => {
	const capability = new ProtoWriter()
	for (let i = 0; i < 100; i++) {
		capability.varintField(1, 6)
	}

	assert.equal(capsOf(cardWire(capability.finish())).length, 64)
})

test('fix1423 control: a short caps list parses and relays whole', () => {
	const wire = cardWire(new ProtoWriter().bytesField(1, new Uint8Array([6, 7])).finish())
	assert.deepEqual(capsOf(wire), [6, 7])
	const longWire = cardWire(new ProtoWriter().bytesField(1, new Uint8Array(5000)).finish())
	assert.equal(capsOf(relayOutgoing(longWire).protoBytes).length, 64, 'the capped record relays')
})
