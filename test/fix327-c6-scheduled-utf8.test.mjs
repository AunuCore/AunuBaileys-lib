// fix327-c6-scheduled-utf8.test.mjs — batch 3.0.27 cluster
// C6-send item 50 (HB-1031 add. 4): the scheduled envelope
// decoder read its string fields with a non-fatal UTF-8
// decoder, so an id (or chat id) carrying invalid UTF-8
// decoded silently to U+FFFD replacement characters — an
// identifier no encoder of this tree could have produced
// — instead of refusing the envelope.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { buildConditionalRevealMessage, decodeScheduledMessage } from '../dist/esm/services/scheduled.js'

const codeOf = (err) => (err !== null && typeof err === 'object' ? err.code : undefined)
const NOW = 1_800_000_000

const validEnvelope = () =>
	buildConditionalRevealMessage(
		{ chatId: '628222@s.whatsapp.net', content: { text: 'later' }, sendAtSeconds: NOW + 3600, nowSeconds: NOW, id: 'sched-1' },
		new Uint8Array(32).fill(9)
	)

// Rebuild the envelope with one raw field replaced by
// hand-written bytes, keeping the sealed payload intact.
const withRawField = (envelope, field, rawBytes) => {
	const writer = new ProtoWriter()
	// Fields 1..3 ride from the valid build: re-encode the
	// same chat/time and copy the payload field verbatim by
	// rebuilding through the writer with the payload bytes
	// recovered from the original envelope layout.
	const original = envelope.bytes
	// Walk the original fields to lift field 3 (payload).
	const fields = []
	let offset = 0
	const readVarint = () => {
		let value = 0n
		let shift = 0n
		for (;;) {
			const byte = original[offset]
			offset += 1
			value |= BigInt(byte & 0x7f) << shift
			if ((byte & 0x80) === 0) {
				return value
			}
			shift += 7n
		}
	}
	while (offset < original.length) {
		const tag = Number(readVarint())
		const fieldNo = tag >> 3
		const wire = tag & 7
		if (wire === 0) {
			fields.push({ fieldNo, wire, value: readVarint() })
		} else if (wire === 2) {
			const length = Number(readVarint())
			fields.push({ fieldNo, wire, value: original.slice(offset, offset + length) })
			offset += length
		} else {
			throw new Error(`unexpected wire type ${wire}`)
		}
	}
	for (const entry of fields) {
		if (entry.fieldNo === field) {
			writer.bytesField(field, rawBytes)
		} else if (entry.wire === 0) {
			writer.varintField(entry.fieldNo, entry.value)
		} else {
			writer.bytesField(entry.fieldNo, entry.value)
		}
	}
	if (!fields.some((entry) => entry.fieldNo === field)) {
		writer.bytesField(field, rawBytes)
	}
	return writer.finish()
}

test('HB-1031 add.4: an envelope id with invalid UTF-8 refuses instead of decoding to U+FFFD', () => {
	const built = validEnvelope()
	const forged = withRawField(built.envelope, 4, new Uint8Array([0x73, 0xff, 0xfe, 0x31]))
	assert.throws(
		() => decodeScheduledMessage(forged, built.revealKey),
		(err) => codeOf(err) === 'scheduled/invalid-envelope'
	)
})

test('HB-1031 add.4: an envelope chat id with invalid UTF-8 refuses', () => {
	const built = validEnvelope()
	const forged = withRawField(built.envelope, 1, new Uint8Array([0x36, 0x32, 0xc3, 0x28, 0x40, 0x73]))
	assert.throws(
		() => decodeScheduledMessage(forged, built.revealKey),
		(err) => codeOf(err) === 'scheduled/invalid-envelope'
	)
})

test('HB-1031 add.4 control: a valid envelope still decodes', () => {
	const built = validEnvelope()
	const decoded = decodeScheduledMessage(built.envelope.bytes, built.revealKey)
	assert.equal(decoded.chatId, '628222@s.whatsapp.net')
	assert.equal(decoded.id, 'sched-1')
	assert.equal(decoded.content.text, 'later')
})
