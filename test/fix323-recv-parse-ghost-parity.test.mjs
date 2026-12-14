// HB-609 addendum 78 regression tests: ghost shapes the encoder
// refuses (empty conversation text, text-less extended text,
// empty interactive buttons) parsed and committed as records no
// relay could ever send. Parse now mirrors the encoder bar:
// ghost text produces no content, ghost buttons/rows drop, and
// a shape left below the bar is refused structurally instead of
// committed.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

const parseOutcome = (bytes) => {
	try {
		return { parsed: parseMessageProto(bytes) }
	} catch (err) {
		return { code: err.code }
	}
}

const relayOk = (content) => {
	buildMessageProto(content)
	return true
}

test('HB-609 add.78: an empty conversation is refused, never committed as { text: "" }', () => {
	const outcome = parseOutcome(new ProtoWriter().stringField(1, '').finish())
	assert.equal(outcome.code, 'content/unknown-shape')
})

test('HB-609 add.78: extended text without text is refused, never committed unrelayable', () => {
	const noText = new ProtoWriter().bytesField(6, new ProtoWriter().stringField(6, 'judul saja').finish()).finish()
	assert.equal(parseOutcome(noText).code, 'content/unknown-shape')
	const emptyText = new ProtoWriter().bytesField(6, new ProtoWriter().stringField(1, '').finish()).finish()
	assert.equal(parseOutcome(emptyText).code, 'content/unknown-shape')
})

test('HB-609 add.78: interactive buttons with empty name or params drop; sound buttons stand', () => {
	const flow = new ProtoWriter()
		.bytesField(1, new ProtoWriter().stringField(1, 'cta_url').stringField(2, '{"id":"b1"}').finish())
		.bytesField(1, new ProtoWriter().stringField(2, '{"id":"b2"}').finish())
		.bytesField(1, new ProtoWriter().stringField(1, 'cta_copy').finish())
		.bytesField(1, new ProtoWriter().stringField(1, 'cta_url').stringField(2, '{"id":"b1"}').finish())
		.finish()
	const interactive = new ProtoWriter()
		.bytesField(2, new ProtoWriter().stringField(1, 'isi kartu').finish())
		.bytesField(6, flow)
		.finish()
	const parsed = parseMessageProto(new ProtoWriter().bytesField(45, interactive).finish())
	assert.deepEqual(parsed.content.interactive.buttons, [{ name: 'cta_url', paramsJson: '{"id":"b1"}' }])
	assert.equal(relayOk(parsed.content), true)
})

test('HB-609 add.78: an interactive shape left with only ghost buttons is refused', () => {
	const flow = new ProtoWriter().bytesField(1, new ProtoWriter().stringField(2, '{"id":"b2"}').finish()).finish()
	const interactive = new ProtoWriter().bytesField(6, flow).finish()
	const outcome = parseOutcome(new ProtoWriter().bytesField(45, interactive).finish())
	assert.equal(outcome.code, 'content/invalid-interactive')
})

test('HB-609 add.78: legacy buttons below the encoder bar produce no buttons content', () => {
	const ghostButton = new ProtoWriter()
		.stringField(6, 'teks tombol')
		.bytesField(9, new ProtoWriter().bytesField(2, new ProtoWriter().stringField(1, 'Label').finish()).finish())
		.finish()
	assert.equal(parseOutcome(new ProtoWriter().bytesField(42, ghostButton).finish()).code, 'content/unknown-shape')
	const noText = new ProtoWriter()
		.bytesField(
			9,
			new ProtoWriter().stringField(1, 'b1').bytesField(2, new ProtoWriter().stringField(1, 'Label').finish()).finish()
		)
		.finish()
	assert.equal(parseOutcome(new ProtoWriter().bytesField(42, noText).finish()).code, 'content/unknown-shape')
})

test('HB-609 add.78: a list whose rows are all ghosts produces no list content', () => {
	const section = new ProtoWriter().bytesField(2, new ProtoWriter().stringField(1, 'Baris').finish()).finish()
	const list = new ProtoWriter().stringField(1, 'Judul').stringField(3, 'Pilih').bytesField(5, section).finish()
	assert.equal(parseOutcome(new ProtoWriter().bytesField(36, list).finish()).code, 'content/unknown-shape')
})

test('HB-609 add.78: a rich response with only empty submessage texts produces no rich content', () => {
	const emptySub = new ProtoWriter().varintField(1, 2).stringField(3, '').finish()
	const rich = new ProtoWriter().bytesField(2, emptySub).finish()
	assert.equal(parseOutcome(new ProtoWriter().bytesField(97, rich).finish()).code, 'content/unknown-shape')
	const mixed = new ProtoWriter()
		.bytesField(2, emptySub)
		.bytesField(2, new ProtoWriter().varintField(1, 2).stringField(3, 'teks sehat').finish())
		.finish()
	const parsed = parseMessageProto(new ProtoWriter().bytesField(97, mixed).finish())
	assert.equal(parsed.content.aiRichResponse.text, 'teks sehat')
	assert.equal(parsed.content.aiRichResponse.additionalTexts, undefined)
	assert.equal(relayOk(parsed.content), true)
})

test('HB-609 add.78 control: sound text, buttons and list shapes parse and relay', () => {
	const text = parseMessageProto(buildMessageProto({ text: 'halo' }))
	assert.equal(text.content.text, 'halo')
	const buttons = parseMessageProto(
		buildMessageProto({ buttons: { contentText: 'pilih', buttons: [{ buttonId: 'b1', displayText: 'Satu' }] } })
	)
	assert.equal(relayOk(buttons.content), true)
	const list = parseMessageProto(
		buildMessageProto({
			list: { title: 'Menu', buttonText: 'Buka', sections: [{ rows: [{ title: 'Baris', rowId: 'r1' }] }] }
		})
	)
	assert.equal(relayOk(list.content), true)
	const extended = parseMessageProto(buildMessageProto({ extendedText: { text: 'halo juga' } }))
	assert.equal(relayOk(extended.content), true)
})
