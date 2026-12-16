// fix325-k-rich-recorded-submessages.test.mjs — Batch
// 3.0.25 group K, item 126 (HB-1075): recorded-bytes
// sub-message builders for the deferred rich primitives
// code/table/latex/inlineImage, riding the HB-1066
// metadata fields (code 5, table 6, latex 8, image 4)
// with generate↔relay byte parity. The typed inner
// shapes stay deferred per HB-1075's adoption condition;
// these builders allocate the recorded-bytes surface and
// refuse bytes that are not a well-formed sub-message.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ProtoWriter } from '../dist/esm/kernel/session/index.js'
import {
	RICH_SUBMESSAGE_TYPE,
	buildMessageProto,
	parseMessageProto,
	richCodeSubmessage,
	richInlineImageSubmessage,
	richLatexSubmessage,
	richTableSubmessage
} from '../dist/esm/services/message-proto.js'

const hex = (bytes) => Buffer.from(bytes).toString('hex')
const fromHex = (text) => Uint8Array.from(Buffer.from(text, 'hex'))

// The catalog-recorded code metadata payload (ai-rich-unified vector).
const CODE_BYTES = fromHex('0801120178')
const TABLE_BYTES = new ProtoWriter().stringField(1, 'a').stringField(2, 'b').finish()
const LATEX_BYTES = new ProtoWriter().stringField(1, 'x^2').finish()
const IMAGE_BYTES = new ProtoWriter().stringField(1, 'https://example.invalid/i.png').finish()

test('the recorded sub-message type table carries TEXT 2 and CODE 5', () => {
	assert.deepEqual({ ...RICH_SUBMESSAGE_TYPE }, { TEXT: 2, CODE: 5 })
})

test('builders stamp the recorded metadata fields', () => {
	assert.deepEqual(richCodeSubmessage(CODE_BYTES), { messageType: 5, code: CODE_BYTES })
	assert.deepEqual(richTableSubmessage(TABLE_BYTES, 6), { messageType: 6, table: TABLE_BYTES })
	assert.deepEqual(richLatexSubmessage(LATEX_BYTES, 8), { messageType: 8, latex: LATEX_BYTES })
	assert.deepEqual(richInlineImageSubmessage(IMAGE_BYTES, 4), { messageType: 4, image: IMAGE_BYTES })
})

test('builders refuse bytes that are not a well-formed recorded sub-message', () => {
	for (const bad of [new Uint8Array(0), new Uint8Array([0xff, 0xff]), 'bytes', null]) {
		assert.throws(() => richCodeSubmessage(bad), (error) => error.code === 'content/invalid-rich')
	}

	assert.throws(() => richTableSubmessage(TABLE_BYTES, -1), (error) => error.code === 'content/invalid-rich')
	assert.throws(() => richLatexSubmessage(LATEX_BYTES, 1.5), (error) => error.code === 'content/invalid-rich')
})

test('built sub-messages round-trip byte-exact through the shared encoder and parser', () => {
	const content = {
		aiRichResponse: {
			text: 'Halo',
			submessages: [
				{ messageType: 2, messageText: 'Halo' },
				richCodeSubmessage(CODE_BYTES),
				richTableSubmessage(TABLE_BYTES, 6),
				richLatexSubmessage(LATEX_BYTES, 8),
				richInlineImageSubmessage(IMAGE_BYTES, 4)
			]
		}
	}
	const bytes = buildMessageProto(content)
	const parsed = parseMessageProto(bytes)
	assert.equal(parsed.content.aiRichResponse.text, 'Halo')
	const subs = parsed.content.aiRichResponse.submessages
	assert.equal(subs.length, 5)
	assert.equal(hex(subs[1].code), hex(CODE_BYTES))
	assert.equal(hex(subs[2].table), hex(TABLE_BYTES))
	assert.equal(hex(subs[3].latex), hex(LATEX_BYTES))
	assert.equal(hex(subs[4].image), hex(IMAGE_BYTES))
	// Generate↔relay parity: re-encoding the parsed content reproduces the bytes.
	assert.equal(hex(buildMessageProto(parsed.content)), hex(bytes))
})

test('golden vector: the four recorded-bytes sub-messages behind one text sub-message', () => {
	const content = {
		aiRichResponse: {
			text: 'Halo',
			submessages: [
				{ messageType: 2, messageText: 'Halo' },
				richCodeSubmessage(CODE_BYTES),
				richTableSubmessage(TABLE_BYTES, 6),
				richLatexSubmessage(LATEX_BYTES, 8),
				richInlineImageSubmessage(IMAGE_BYTES, 4)
			]
		}
	}
	// spec/content-catalog.md vector ai-rich-recorded-submessages (HB-1075).
	assert.equal(
		hex(buildMessageProto(content)),
		'8a06530801120808021a0448616c6f120908052a050801120178120a080632060a01611201621209080842050a03785e3212230804221f0a1d68747470733a2f2f6578616d706c652e696e76616c69642f692e706e67'
	)
})
