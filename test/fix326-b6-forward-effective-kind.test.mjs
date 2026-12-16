// Fix 3.0.26 regression tests, cluster B6-content item 41
// (HB-743 addendum 2): the <biz> requirement and the secret
// stamp were judged by the raw content kind, so a forward
// wrapper around a biz-required card shipped without either
// — the wire carries the inner shape, and the obligations
// belong to it. buildOutgoing now judges the effective
// (forward-unwrapped) kind.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildOutgoing, contentStampsMessageSecret, effectiveContentKindOf, relayOutgoing } from '../dist/esm/services/content.js'
import { parseMessageProto } from '../dist/esm/services/message-proto.js'

const interactiveCard = {
	interactive: {
		bodyText: 'hi',
		buttons: [{ name: 'quick_reply', paramsJson: JSON.stringify({ id: 'x' }) }]
	}
}

test('HB-743 add.2: a forwarded biz-required card owes the biz companion and the secret stamp', () => {
	const forwarded = { forward: { content: interactiveCard } }
	assert.equal(effectiveContentKindOf(forwarded), 'interactive')
	assert.equal(contentStampsMessageSecret(forwarded), true)

	const built = buildOutgoing(forwarded)
	assert.equal(built.requiresBiz, true)
	assert.equal(built.messageSecret?.length, 32)
	assert.equal(parseMessageProto(built.protoBytes).messageSecret?.length, 32)
})

test('HB-743 add.2: nested forwards unwrap to the inner kind', () => {
	const nested = { forward: { content: { forward: { content: interactiveCard } } } }
	assert.equal(effectiveContentKindOf(nested), 'interactive')
	assert.equal(buildOutgoing(nested).requiresBiz, true)
})

test('HB-743 add.2: a forwarded plain text owes neither', () => {
	const forwarded = { forward: { content: { text: 'hi' } } }
	assert.equal(effectiveContentKindOf(forwarded), 'text')
	assert.equal(contentStampsMessageSecret(forwarded), false)

	const built = buildOutgoing(forwarded)
	assert.equal(built.requiresBiz, false)
	assert.equal(built.messageSecret, undefined)
})

test('HB-743 add.2: relaying a forwarded card keeps the biz requirement and the stamp', () => {
	const built = buildOutgoing({ forward: { content: interactiveCard } })
	const relayed = relayOutgoing(built.protoBytes)
	assert.equal(relayed.requiresBiz, true)
	assert.equal(relayed.messageSecret?.length, 32)
})
