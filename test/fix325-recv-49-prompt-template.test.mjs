// Fix 3.0.25 regression tests — HB-1065/HB-1068 (one
// fix, duplicate entries): BotMetadata.promptTemplateMetadata
// (field 47, wire tag 378) was unallocated — a rich tag
// card carrying a prompt-template key lost it at parse
// and could not be generated. The field now encodes and
// parses as BotPromptTemplateMetadata{promptKey: 1}
// under the identifier domain. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

const PEER = '6281281@s.whatsapp.net'
const VECTOR =
	'c206260a248a06210801120808021a0448616c6f2213a80101b00101c2030712053040626f749804049a02613a5f2a163632383132383140732e77686174736170702e6e6574520c1a0a41756e75436f72652d315a00d2012433663963316532612d303030302d343030302d383030302d303030303030303030303031fa020d0a0b6772656574696e672d7631'
const hex = (bytes) => [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
const fromHex = (text) => new Uint8Array(text.match(/../g).map((pair) => parseInt(pair, 16)))

test('HB-1065: the catalog vector encodes byte-exact with promptKey at tag 378', () => {
	const bytes = buildMessageProto({
		richTagCard: {
			text: 'Halo',
			modelNameOverride: 'AunuCore-1',
			invokerJid: PEER,
			messageDisclaimerText: '',
			botResponseId: '3f9c1e2a-0000-4000-8000-000000000001',
			promptKey: 'greeting-v1'
		}
	})
	assert.equal(hex(bytes), VECTOR)
	assert.ok(hex(bytes).includes('fa020d0a0b'), 'field 47 (tag fa02) wraps promptKey field 1')
})

test('HB-1065: promptKey parses back from the vector', () => {
	const parsed = parseMessageProto(fromHex(VECTOR))
	assert.equal(parsed.content.richTagCard.promptKey, 'greeting-v1')
})

test('HB-1065: encode refuses a promptKey outside the identifier domain', () => {
	assert.throws(
		() => buildMessageProto({ richTagCard: { text: 'Halo', promptKey: 'bad key' } }),
		(error) => error?.code === 'content/invalid-rich-tag-card'
	)
})

test('HB-1065: a wire promptKey with control characters reads as absent', () => {
	const bytes = buildMessageProto({ richTagCard: { text: 'Halo', promptKey: 'clean-key' } })
	const tampered = new Uint8Array(bytes)
	const at = hex(tampered).indexOf('636c65616e2d6b6579')
	assert.ok(at >= 0)
	tampered[at / 2 + 1] = 0x01
	const parsed = parseMessageProto(tampered)
	assert.equal(parsed.content.richTagCard.promptKey, undefined)
})
