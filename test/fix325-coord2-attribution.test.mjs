// fix325-coord2-attribution.test.mjs — batch 3.0.25 COORD2
// item 225 (D-1704-C addendum 2), attribution facet: the
// channel-status attribution the publish surface merges onto
// the content root now encodes into ContextInfo —
// statusAttributions on field 65 (type field 1, the
// newsletter-status type 9) and featureEligibilities on
// field 49 (canBeReshared field 4) — and parses back. Before
// this slice buildMessageProto ignored the
// channelStatusAttribution key and the stanza never changed.

import assert from 'node:assert/strict'
import test from 'node:test'

import { readProtoFields } from '../dist/esm/kernel/session/proto.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import { buildChannelStatusPublishNode } from '../dist/esm/services/newsletter-status.js'

const ATTRIBUTION = { statusAttributions: [{ type: 9 }], featureEligibilities: { canBeReshared: true } }
const GOLDEN = '32100a01788a010a8a030220018a04020809'

const hex = (bytes) => Buffer.from(bytes).toString('hex')

/** Independent field walk: message -> extendedText (6) -> contextInfo (17) -> fields. */
const contextFieldsOf = (bytes) => {
	const message = readProtoFields(bytes)
	const extended = message.find((field) => field.field === 6 && field.wire === 2)
	assert.ok(extended, 'the attributed text rides the extended-text form')
	const inner = readProtoFields(extended.bytes)
	const context = inner.find((field) => field.field === 17 && field.wire === 2)
	assert.ok(context, 'the extended text carries a contextInfo')
	return readProtoFields(context.bytes)
}

test('item 225: the recorded attribution encodes fields 65/49 exactly (golden vector)', () => {
	const bytes = buildMessageProto({ text: 'x', channelStatusAttribution: ATTRIBUTION })
	assert.equal(hex(bytes), GOLDEN, 'the full message matches the catalog golden vector channel-status-attribution-basic')

	const fields = contextFieldsOf(bytes)
	const eligibilities = fields.filter((field) => field.field === 49 && field.wire === 2)
	assert.equal(eligibilities.length, 1, 'exactly one featureEligibilities field')
	const eligibilitiesFields = readProtoFields(eligibilities[0].bytes)
	assert.deepEqual(
		eligibilitiesFields.map((field) => [field.field, field.wire, field.varint]),
		[[4, 0, 1n]],
		'canBeReshared is field 4, varint true'
	)

	const attributions = fields.filter((field) => field.field === 65 && field.wire === 2)
	assert.equal(attributions.length, 1, 'exactly one statusAttributions entry')
	const attributionFields = readProtoFields(attributions[0].bytes)
	assert.deepEqual(
		attributionFields.map((field) => [field.field, field.wire, field.varint]),
		[[1, 0, 9n]],
		'the attribution type is field 1, varint 9 (newsletter status)'
	)
})

test('item 225: the attribution round-trips through parse and re-encode', () => {
	const bytes = buildMessageProto({ text: 'x', channelStatusAttribution: ATTRIBUTION })
	const parsed = parseMessageProto(bytes)
	assert.deepEqual(parsed.content.extendedText.channelStatusAttribution, ATTRIBUTION, 'parse surfaces the attribution on the content')
	assert.equal(hex(buildMessageProto(parsed.content)), GOLDEN, 're-encoding the parsed content reproduces the golden bytes')
})

test('item 225: the channel-status publish path encodes the attribution into the stanza', () => {
	const node = buildChannelStatusPublishNode({
		jid: '120363001@newsletter',
		id: 'CS-1',
		content: { text: 'x' },
		attribution: true
	})
	const plaintext = node.content.find((child) => child.tag === 'plaintext')
	assert.ok(plaintext, 'the publish stanza carries its plaintext child')
	assert.equal(hex(plaintext.content), GOLDEN, 'the published proto bytes carry fields 65/49')

	const plain = buildChannelStatusPublishNode({ jid: '120363001@newsletter', id: 'CS-2', content: { text: 'x' } })
	assert.equal(hex(plain.content[0].content), '0a0178', 'without attribution the publish bytes stay the plain conversation form')
})

test('item 225: no attribution requested, no attribution fields (control)', () => {
	assert.equal(hex(buildMessageProto({ text: 'x' })), '0a0178', 'plain text keeps the conversation form')
	const extended = buildMessageProto({ extendedText: { text: 'x' } })
	const fields = readProtoFields(readProtoFields(extended).find((field) => field.field === 6).bytes)
	assert.equal(fields.some((field) => field.field === 17), false, 'an unattributed extended text carries no contextInfo at all')
})

test('item 225: shape-level attribution, multiple entries and canBeReshared false all encode', () => {
	const bytes = buildMessageProto({
		extendedText: {
			text: 'ola',
			channelStatusAttribution: { statusAttributions: [{ type: 1 }, { type: 9 }], featureEligibilities: { canBeReshared: false } }
		}
	})
	const fields = contextFieldsOf(bytes)
	assert.equal(fields.filter((field) => field.field === 65).length, 2, 'both attribution entries encode')
	const parsed = parseMessageProto(bytes)
	assert.deepEqual(parsed.content.extendedText.channelStatusAttribution, {
		statusAttributions: [{ type: 1 }, { type: 9 }],
		featureEligibilities: { canBeReshared: false }
	})
	assert.equal(hex(buildMessageProto(parsed.content)), hex(bytes), 'the multi-entry form round-trips byte-identically')
})

test('item 225: malformed attributions refuse structured instead of encoding a different facet', () => {
	const refuses = (content, label) =>
		assert.throws(
			() => buildMessageProto(content),
			(error) => error?.code === 'content/invalid-status-attribution',
			label
		)

	refuses({ text: 'x', channelStatusAttribution: { statusAttributions: [{ type: 10 }] } }, 'a type past the recorded enum domain refuses')
	refuses({ text: 'x', channelStatusAttribution: { statusAttributions: [{ type: 1.5 }] } }, 'a fractional type refuses')
	refuses({ text: 'x', channelStatusAttribution: { statusAttributions: [{ type: '9' }] } }, 'a string type refuses')
	refuses({ text: 'x', channelStatusAttribution: { statusAttributions: [] } }, 'an empty attribution list refuses')
	refuses({ text: 'x', channelStatusAttribution: { featureEligibilities: { canBeReshared: 'yes' } } }, 'a non-boolean canBeReshared refuses')
	refuses({ text: 'x', channelStatusAttribution: { statusAttributions: [{ type: 9, actionUrl: 'https://example.test' }] } }, 'an unrecorded entry key refuses')
	refuses({ text: 'x', channelStatusAttribution: {} }, 'an attribution naming no facet refuses')
	refuses(
		{ reaction: { key: { chat: '628111@s.whatsapp.net', id: 'M1', fromMe: false }, text: 'ok' }, channelStatusAttribution: ATTRIBUTION },
		'a kind with no context slot refuses by name instead of dropping the attribution'
	)
})

test('item 225: a wire attribution outside the recorded domain drops at parse, the message stands', () => {
	// Hand-built extended text whose contextInfo carries a
	// statusAttributions entry of type 42 (outside the
	// recorded domain) beside a valid type 9.
	const context = Buffer.from('8a0402082a8a04020809', 'hex')
	const inner = Buffer.concat([Buffer.from('0a0178', 'hex'), Buffer.from([0x8a, 0x01, context.length]), context])
	const bytes = new Uint8Array(Buffer.concat([Buffer.from([0x32, inner.length]), inner]))
	const parsed = parseMessageProto(bytes)
	assert.equal(parsed.content.extendedText.text, 'x', 'the message itself parses')
	assert.deepEqual(
		parsed.content.extendedText.channelStatusAttribution,
		{ statusAttributions: [{ type: 9 }] },
		'only the in-domain attribution entry surfaces'
	)
})
