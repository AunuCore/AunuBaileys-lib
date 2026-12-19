// fix1426 (HB-1022 addendum 5): four recorded status
// enums parsed verbatim past their encoder domains, so
// the committed record's relay refused
// 'content/invalid-status-*'. Values outside the
// recorded domain now read as absent (the required
// link-preview style degrades to its 0 default).

import assert from 'node:assert/strict'
import test from 'node:test'

import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import { relayOutgoing } from '../dist/esm/services/content.js'

const wireOf = (field, inner) => new ProtoWriter().bytesField(field, inner).finish()
const contentOf = (wire) => parseMessageProto(wire).content

test('fix1426: statusLinkPreview style outside 0..3 degrades to the 0 default', () => {
	const wire = wireOf(130, new ProtoWriter().varintField(1, 999).finish())
	assert.equal(contentOf(wire).statusLinkPreview.style, 0)
	assert.equal(contentOf(relayOutgoing(wire).protoBytes).statusLinkPreview.style, 0, 'the degraded record relays')
})

test('fix1426: statusNotification type outside 0..4 reads as absent', () => {
	const wire = wireOf(98, new ProtoWriter().varintField(3, 99).finish())
	assert.equal(contentOf(wire).statusNotification.type, undefined)
	assert.equal(contentOf(relayOutgoing(wire).protoBytes).statusNotification.type, undefined)
})

test('fix1426: statusQuoted type other than the recorded 1 reads as absent', () => {
	for (const value of [0, 7]) {
		const wire = wireOf(109, new ProtoWriter().varintField(1, value).stringField(2, 'jawab').finish())
		assert.equal(contentOf(wire).statusQuoted.type, undefined, `type ${value} is not the recorded value`)
		assert.equal(contentOf(relayOutgoing(wire).protoBytes).statusQuoted.text, 'jawab', 'the quote itself relays')
	}
})

test('fix1426: statusStickerInteraction type outside 0..1 reads as absent', () => {
	const wire = wireOf(110, new ProtoWriter().stringField(2, 'stk-1').varintField(3, 5).finish())
	assert.equal(contentOf(wire).statusStickerInteraction.type, undefined)
	assert.equal(contentOf(relayOutgoing(wire).protoBytes).statusStickerInteraction.stickerKey, 'stk-1')
})

test('fix1426 control: recorded enum values parse and relay whole', () => {
	assert.equal(contentOf(wireOf(130, new ProtoWriter().varintField(1, 3).finish())).statusLinkPreview.style, 3)
	assert.equal(contentOf(wireOf(98, new ProtoWriter().varintField(3, 4).finish())).statusNotification.type, 4)
	assert.equal(contentOf(wireOf(109, new ProtoWriter().varintField(1, 1).finish())).statusQuoted.type, 1)
	assert.equal(contentOf(wireOf(110, new ProtoWriter().varintField(3, 1).finish())).statusStickerInteraction.type, 1)
	const built = buildMessageProto({ statusQuoted: { type: 1, text: 'jawab' } })
	assert.equal(contentOf(built).statusQuoted.type, 1)
})
