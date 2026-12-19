// fix1425 (HB-1022 addendum 4): the pollCreation parse
// committed selectableCount verbatim, so 999 beside two
// options (and 0) parsed into a record whose relay
// refused 'content/invalid-poll-options'. A value
// outside 1..options.length now reads as absent.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import { relayOutgoing } from '../dist/esm/services/content.js'

const pollWire = (options, selectableCount) => {
	const inner = new ProtoWriter().stringField(2, 'Makan apa?')
	for (const option of options) {
		inner.bytesField(3, new ProtoWriter().stringField(1, option).finish())
	}

	if (selectableCount !== undefined) {
		inner.varintField(4, selectableCount)
	}

	return new ProtoWriter().bytesField(64, inner.finish()).finish()
}

const pollOf = (wire) => parseMessageProto(wire).content.pollCreation

test('fix1425: a selectableCount past the option count reads as absent', () => {
	const parsed = pollOf(pollWire(['Nasi', 'Mie'], 999))
	assert.equal(parsed.selectableCount, undefined)
	assert.deepEqual(parsed.options, ['Nasi', 'Mie'], 'the poll itself still commits')
})

test('fix1425: a selectableCount of 0 reads as absent', () => {
	assert.equal(pollOf(pollWire(['Nasi', 'Mie'], 0)).selectableCount, undefined)
})

test('fix1425: the degraded record relays instead of refusing', () => {
	const relayed = pollOf(relayOutgoing(pollWire(['Nasi', 'Mie'], 999)).protoBytes)
	assert.equal(relayed.selectableCount, undefined)
	assert.deepEqual(relayed.options, ['Nasi', 'Mie'])
})

test('fix1425 control: an in-domain selectableCount parses and relays', () => {
	assert.equal(pollOf(pollWire(['Nasi', 'Mie'], 2)).selectableCount, 2, 'the ceiling itself stands')
	assert.equal(pollOf(pollWire(['Nasi', 'Mie'], 1)).selectableCount, 1)
	const built = buildMessageProto({ pollCreation: { name: 'Makan apa?', options: ['Nasi', 'Mie'], selectableCount: 1 } })
	assert.equal(pollOf(built).selectableCount, 1)
	assert.equal(pollOf(relayOutgoing(built).protoBytes).selectableCount, 1)
})
