// Fix 3.0.25 regression tests — HB-1066:
// AIRichResponseMessage.unifiedResponse (field 3:
// data 1 = JSON string, gzipData 2) and the per-kind
// sub-message metadata fields (gridImage 2, image 4,
// code 5, table 6, dynamic 7, latex 8, map 9,
// contentItems 10) were unallocated — a rich response
// carrying them lost both at parse and could not be
// generated. They now round-trip byte-exact; metadata
// payloads ride as their recorded sub-message bytes
// without invented inner shapes. Fully offline.

import assert from 'node:assert/strict'
import { gzipSync } from 'node:zlib'
import test from 'node:test'

import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

const VECTOR =
	'8a06380801120808021a0448616c6f120908052a0508011201781a1f0a1d7b2274797065223a2274657874222c2274657874223a2248616c6f227d'
const hex = (bytes) => [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
const fromHex = (text) => new Uint8Array(text.match(/../g).map((pair) => parseInt(pair, 16)))

test('HB-1066: the catalog vector encodes byte-exact (code metadata + unified data)', () => {
	const bytes = buildMessageProto({
		aiRichResponse: {
			text: 'Halo',
			submessages: [
				{ messageType: 2, messageText: 'Halo' },
				{ messageType: 5, code: new Uint8Array([8, 1, 18, 1, 120]) }
			],
			unifiedResponse: { data: '{"type":"text","text":"Halo"}' }
		}
	})
	assert.equal(hex(bytes), VECTOR)
})

test('HB-1066: the vector parses back with metadata and unified data intact, and re-encodes identically', () => {
	const parsed = parseMessageProto(fromHex(VECTOR))
	assert.equal(parsed.content.aiRichResponse.text, 'Halo')
	assert.deepEqual([...parsed.content.aiRichResponse.submessages[1].code], [8, 1, 18, 1, 120])
	assert.equal(parsed.content.aiRichResponse.unifiedResponse.data, '{"type":"text","text":"Halo"}')
	assert.equal(hex(buildMessageProto(parsed.content)), VECTOR)
})

test('HB-1066: gzipData round-trips', () => {
	const gzipData = new Uint8Array(gzipSync('{"type":"text"}'))
	const bytes = buildMessageProto({ aiRichResponse: { text: 'Halo', unifiedResponse: { gzipData } } })
	const parsed = parseMessageProto(bytes)
	assert.deepEqual([...parsed.content.aiRichResponse.unifiedResponse.gzipData], [...gzipData])
})

test('HB-1066: a metadata-only sub-message is sound content', () => {
	const bytes = buildMessageProto({
		aiRichResponse: { text: '', submessages: [{ messageType: 6, table: new Uint8Array([10, 1, 65]) }] }
	})
	const parsed = parseMessageProto(bytes)
	assert.deepEqual([...parsed.content.aiRichResponse.submessages[0].table], [10, 1, 65])
})

test('HB-1066: encode refuses non-JSON unified data', () => {
	assert.throws(
		() => buildMessageProto({ aiRichResponse: { text: 'Halo', unifiedResponse: { data: 'not json {' } } }),
		(error) => error?.code === 'content/invalid-rich'
	)
})

test('HB-1066: encode refuses additionalTexts that diverge from the sub-message texts', () => {
	assert.throws(
		() =>
			buildMessageProto({
				aiRichResponse: {
					text: 'one',
					additionalTexts: ['forged'],
					submessages: [
						{ messageType: 2, messageText: 'one' },
						{ messageType: 2, messageText: 'two' }
					]
				}
			}),
		(error) => error?.code === 'content/invalid-rich'
	)
})

test('HB-1066: the card envelope carries unifiedResponse and sub-message metadata too', () => {
	const bytes = buildMessageProto({
		richTagCard: {
			submessages: [{ messageType: 8, latex: new Uint8Array([10, 3, 120, 43, 121]) }],
			unifiedResponse: { data: '{"type":"latex"}' }
		}
	})
	const parsed = parseMessageProto(bytes)
	assert.deepEqual([...parsed.content.richTagCard.submessages[0].latex], [10, 3, 120, 43, 121])
	assert.equal(parsed.content.richTagCard.unifiedResponse.data, '{"type":"latex"}')
})
