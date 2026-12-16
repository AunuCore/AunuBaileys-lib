// Fix 3.0.25 regression tests — HB-1067:
// BotMetadata.messageDisclaimerText (field 11) and
// botResponseId (field 26) were unallocated. The recorded
// rich envelope stamps the disclaimer (even empty) and a
// response UUID on every card; both were dropped at parse
// and could not be generated. They now round-trip under
// their domains. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

const RESPONSE_ID = '3f9c1e2a-0000-4000-8000-000000000001'

test('HB-1067: disclaimer and response id round-trip through the card', () => {
	const bytes = buildMessageProto({
		richTagCard: { text: 'Halo', messageDisclaimerText: 'AI-generated content', botResponseId: RESPONSE_ID }
	})
	const parsed = parseMessageProto(bytes)
	assert.equal(parsed.content.richTagCard.messageDisclaimerText, 'AI-generated content')
	assert.equal(parsed.content.richTagCard.botResponseId, RESPONSE_ID)
})

test('HB-1067: the recorded empty disclaimer stamp is preserved, not dropped', () => {
	const bytes = buildMessageProto({ richTagCard: { text: 'Halo', messageDisclaimerText: '' } })
	const parsed = parseMessageProto(bytes)
	assert.equal(parsed.content.richTagCard.messageDisclaimerText, '')
})

test('HB-1067: encode refuses a botResponseId outside the identifier domain', () => {
	assert.throws(
		() => buildMessageProto({ richTagCard: { text: 'Halo', botResponseId: 'not a uuid' } }),
		(error) => error?.code === 'content/invalid-rich-tag-card'
	)
})

test('HB-1067: encode refuses an over-cap disclaimer', () => {
	assert.throws(
		() => buildMessageProto({ richTagCard: { text: 'Halo', messageDisclaimerText: 'x'.repeat(4097) } }),
		(error) => error?.code === 'content/invalid-rich-tag-card'
	)
})

test('HB-1067 control: a card without the new fields stays byte-identical to the recorded vector', () => {
	const bytes = buildMessageProto({
		richTagCard: { text: 'Halo', modelNameOverride: 'AunuCore-1', invokerJid: '6281281@s.whatsapp.net', caps: [6, 7] }
	})
	const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
	assert.equal(
		hex,
		'c206260a248a06210801120808021a0448616c6f2213a80101b00101c2030712053040626f749804049a022e3a2c2a163632383132383140732e77686174736170702e6e6574520c1a0a41756e75436f72652d316a040a020607'
	)
})
