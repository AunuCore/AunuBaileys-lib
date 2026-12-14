// HB-1022 addendum 2 regression tests: wire coordinates outside
// the earth range parsed and committed as fact, then failed the
// encoder's own range gate on relay. The parse side now binds
// latitude to -90..90 and longitude to -180..180 on both the
// plain and live location arms; out-of-range coordinates
// produce no location content, exactly like absent ones.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

const fixed64Field = (field, value) => {
	const out = new Uint8Array(9)
	out[0] = field * 8 + 1
	new DataView(out.buffer).setFloat64(1, value, true)
	return out
}

const join = (chunks) => {
	const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
	const out = new Uint8Array(total)
	let offset = 0
	for (const chunk of chunks) {
		out.set(chunk, offset)
		offset += chunk.length
	}

	return out
}

const locationMessage = (field, latitude, longitude) =>
	new ProtoWriter().bytesField(field, join([fixed64Field(1, latitude), fixed64Field(2, longitude)])).finish()

const parseOutcome = (bytes) => {
	try {
		return { parsed: parseMessageProto(bytes) }
	} catch (err) {
		return { code: err.code }
	}
}

test('HB-1022 add.2: a latitude past the pole produces no location content', () => {
	const outcome = parseOutcome(locationMessage(5, 91, 107))
	assert.equal(outcome.code, 'content/unknown-shape')
})

test('HB-1022 add.2: a longitude past the antimeridian produces no location content', () => {
	const outcome = parseOutcome(locationMessage(5, -6, -181))
	assert.equal(outcome.code, 'content/unknown-shape')
})

test('HB-1022 add.2: the live arm binds the same range', () => {
	const outcome = parseOutcome(locationMessage(18, 999, 0))
	assert.equal(outcome.code, 'content/unknown-shape')
})

test('HB-1022 add.2 control: in-range and boundary coordinates parse and relay', () => {
	const parsed = parseMessageProto(locationMessage(5, -6.2, 106.8))
	assert.equal(parsed.content.location.latitude, -6.2)
	assert.equal(parsed.content.location.longitude, 106.8)
	const boundary = parseMessageProto(locationMessage(5, -90, 180))
	assert.equal(boundary.content.location.latitude, -90)
	assert.equal(boundary.content.location.longitude, 180)
	const live = parseMessageProto(locationMessage(18, 0, 0))
	assert.equal(live.content.location.live, true)
	// The committed record relays through the encoder's range gate.
	buildMessageProto(parsed.content)
})
