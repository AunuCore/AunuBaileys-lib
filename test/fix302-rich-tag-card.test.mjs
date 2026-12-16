// Fix 3.0.2 regression tests: HB-604 — the rich tag card content kind.
// The envelope shape is the recorded one (bot-forwarded wrapper field
// 104 around a rich response field 97 with the forward stamp; the tag
// in the outer message context info's bot metadata, field 35/7). The
// reference bytes below were produced by encoding that recorded shape
// with the reference proto encoder; the v3 golden vector carries the
// identical field content in the tree's canonical field order
// (content first, message context info last — the order every other
// kind's context stamp already uses). Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { PN_ONLY_CONTENT_KINDS, resolveOutboundAddress } from '../dist/esm/identity/index.js'
import { buildOutgoing, relayOutgoing } from '../dist/esm/services/content.js'
import { buildMessageProto, contentKindOf, parseMessageProto } from '../dist/esm/services/message-proto.js'

const REFERENCE_HEX =
	'9a022e3a2c2a163632383132383140732e77686174736170702e6e6574520c1a0a41756e75436f72652d316a040a020607' +
	'c206260a248a06210801120808021a0448616c6f2213a80101b00101c2030712053040626f74980404'
const GOLDEN_HEX =
	'c206260a248a06210801120808021a0448616c6f2213a80101b00101c2030712053040626f74980404' +
	'9a022e3a2c2a163632383132383140732e77686174736170702e6e6574520c1a0a41756e75436f72652d316a040a020607'

const SPEC = {
	text: 'Halo',
	modelNameOverride: 'AunuCore-1',
	invokerJid: '6281281@s.whatsapp.net',
	caps: ['RICH_RESPONSE_TABLE', 'RICH_RESPONSE_CODE']
}

const PARSED_CARD = {
	text: 'Halo',
	botJid: '0@bot',
	invokerJid: '6281281@s.whatsapp.net',
	modelNameOverride: 'AunuCore-1',
	caps: [6, 7]
}

const hex = (bytes) => Buffer.from(bytes).toString('hex')
const unhex = (text) => new Uint8Array(Buffer.from(text, 'hex'))

test('HB-604: the golden vector matches the recorded envelope byte for byte', () => {
	const bytes = buildMessageProto({ richTagCard: SPEC })
	assert.equal(hex(bytes), GOLDEN_HEX)
})

test('HB-604: the reference-encoded envelope parses into the same card', () => {
	const parsed = parseMessageProto(unhex(REFERENCE_HEX))
	assert.deepEqual(parsed.content, { richTagCard: PARSED_CARD })
	assert.equal(parsed.aiLabel, true, 'the bot metadata entry is present on the envelope')
	assert.equal(parsed.messageSecret, undefined, 'the recorded builder envelope carries no secret by itself')
})

test('HB-604: generate and parse are one function pair (roundtrip)', () => {
	const parsed = parseMessageProto(buildMessageProto({ richTagCard: SPEC }))
	assert.deepEqual(parsed.content, { richTagCard: PARSED_CARD })
	assert.equal(contentKindOf(parsed.content), 'richTagCard')
})

test('HB-604: buildOutgoing stamps a messageSecret without a biz requirement', () => {
	const built = buildOutgoing({ richTagCard: { text: 'Halo' } })
	assert.equal(built.requiresBiz, false, 'the recorded envelope carries no <biz> node requirement')
	assert.ok(built.messageSecret instanceof Uint8Array && built.messageSecret.length === 32, 'a secret is always stamped')
	const parsed = parseMessageProto(built.protoBytes)
	assert.deepEqual(parsed.messageSecret, built.messageSecret)
	assert.deepEqual(parsed.content, { richTagCard: { text: 'Halo', botJid: '0@bot' } })
})

test('HB-604: relay preserves the tag and the stamp; an unstamped card gains a stamp', () => {
	const built = buildOutgoing({ richTagCard: SPEC })
	const relayed = relayOutgoing(built.protoBytes)
	const parsed = parseMessageProto(relayed.protoBytes)
	assert.deepEqual(parsed.messageSecret, built.messageSecret, 'the existing stamp is preserved across relay')
	assert.deepEqual(parsed.content, { richTagCard: PARSED_CARD })

	const gained = relayOutgoing(unhex(REFERENCE_HEX))
	const gainedParsed = parseMessageProto(gained.protoBytes)
	assert.ok(gainedParsed.messageSecret instanceof Uint8Array && gainedParsed.messageSecret.length === 32)
	assert.deepEqual(gainedParsed.content, { richTagCard: PARSED_CARD }, 'the tag survives the relay rebuild intact')
})

test('HB-604: explicit submessages roundtrip; a single text submessage surfaces as text', () => {
	const built = buildMessageProto({
		richTagCard: { submessages: [{ messageText: 'satu' }, { messageType: 2, messageText: 'dua' }], botJid: '123@bot' }
	})
	const parsed = parseMessageProto(built)
	assert.deepEqual(parsed.content, {
		richTagCard: {
			submessages: [
				{ messageType: 2, messageText: 'satu' },
				{ messageType: 2, messageText: 'dua' }
			],
			botJid: '123@bot'
		}
	})
})

test('HB-604: malformed cards are rejected structurally, never silently dropped', () => {
	const invalid = (content) => assert.throws(() => buildMessageProto(content), (err) => err.code === 'content/invalid-rich-tag-card')
	invalid({ richTagCard: {} })
	invalid({ richTagCard: { text: '' } })
	invalid({ richTagCard: { text: 'Halo', modelNameOverride: '' } })
	invalid({ richTagCard: { text: 'Halo', invokerJid: 'bukan-alamat' } })
	invalid({ richTagCard: { text: 'Halo', caps: ['TIDAK_TERCATAT'] } })
	invalid({ richTagCard: { text: 'Halo', caps: [-1] } })
	invalid({ richTagCard: { text: 'Halo', caps: 'RICH_RESPONSE_TABLE' } })
	invalid({ richTagCard: { submessages: [{}] } })
	// A numeric capability outside the recorded names is still accepted
	// verbatim (the recorded builder accepts raw numbers).
	assert.doesNotThrow(() => buildMessageProto({ richTagCard: { text: 'Halo', caps: [6, 999] } }))
})

test('HB-604: the kind is address-agnostic — a LID address is neither rewritten nor held', () => {
	assert.equal(PN_ONLY_CONTENT_KINDS.has('richTagCard'), false)
	const lid = '100000000000001@lid'
	assert.deepEqual(resolveOutboundAddress({ address: lid, contentKind: 'richTagCard' }), { address: lid, rewritten: false })
	assert.deepEqual(
		resolveOutboundAddress({ address: lid, contentKind: 'richTagCard', alternateAddress: '6281281@s.whatsapp.net' }),
		{ address: lid, rewritten: false },
		'even with a PN alternate known, the card keeps the LID address'
	)
})
