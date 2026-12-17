// fix327-c6-builder-caps.test.mjs — batch 3.0.27 cluster
// C6-send items 94 (HB-982 add. 161) and 95 (HB-982
// add. 162).
//
// Item 94: the builders' add-time caps counted raw copies
// although the encoders dedupe (interactive buttons per
// params id, classic buttons per buttonId, carousel cards
// per encoded bytes), so a set the encoder accepts as one
// unique entry exhausted the builder cap and the next
// distinct entry was refused.
// Item 95: AIRich table cells and suggestions took only a
// typeof check — empty/whitespace/control cells and
// unbounded cell lengths were retained for the builder's
// lifetime although every sibling text gate caps and
// refuses them.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { AIRichBuilder, ButtonBuilder, ButtonV2Builder, CarouselBuilder } from '../dist/esm/services/message-builder.js'
import { compileRichMessage } from '../dist/esm/services/rich-message.js'

const codeOf = (err) => (err !== null && typeof err === 'object' ? err.code : undefined)

test('HB-982 add.161: 32 copies of one reply id leave room for a distinct button', () => {
	const builder = new ButtonBuilder()
	builder.setBody('pick')
	for (let i = 0; i < 32; i += 1) {
		builder.addReply('Same', 'same-id')
	}
	builder.addReply('Other', 'other-id')
	const built = builder.build()
	const buttons = built.content.interactive.buttons
	assert.equal(buttons.length, 2, 'duplicate adds collapse on the encoder key, first copy wins')
})

test('HB-982 add.161: the button cap still refuses the 33rd unique button', () => {
	const builder = new ButtonBuilder()
	builder.setBody('pick')
	for (let i = 0; i < 32; i += 1) {
		builder.addReply(`B${i}`, `id-${i}`)
	}
	assert.throws(
		() => builder.addReply('B32', 'id-32'),
		(err) => codeOf(err) === 'content/builder-invalid-input'
	)
})

test('HB-982 add.161: url and copy actions dedupe on the encoder button key', () => {
	const builder = new ButtonBuilder()
	builder.setBody('pick')
	for (let i = 0; i < 32; i += 1) {
		builder.addUrl('Site', 'https://example.com/a')
	}
	builder.addCopy('Copy', 'CODE1')
	for (let i = 0; i < 31; i += 1) {
		builder.addCopy('Copy', 'CODE1')
	}
	builder.addReply('Other', 'other-id')
	assert.ok(builder.build().protoBytes.length > 0)
})

test('HB-982 add.161: classic buttons dedupe per buttonId at the cap', () => {
	const builder = new ButtonV2Builder()
	builder.setBody('pick')
	for (let i = 0; i < 32; i += 1) {
		builder.addButton('Same', 'same-id')
	}
	builder.addButton('Other', 'other-id')
	assert.ok(builder.build().protoBytes.length > 0)
	const full = new ButtonV2Builder()
	full.setBody('pick')
	for (let i = 0; i < 32; i += 1) {
		full.addButton(`B${i}`, `id-${i}`)
	}
	assert.throws(
		() => full.addButton('B32', 'id-32'),
		(err) => codeOf(err) === 'content/builder-invalid-input'
	)
})

const cardOf = (label) => {
	const builder = new ButtonBuilder()
	builder.setBody(label)
	builder.setImage('https://example.com/i.png')
	builder.addReply('Go', `go-${label}`)
	return builder.toCard()
}

test('HB-982 add.161: carousel room is judged after dedupe against the held cards', () => {
	const carousel = new CarouselBuilder()
	carousel.setBody('cards')
	const first31 = []
	for (let i = 0; i < 31; i += 1) {
		first31.push(cardOf(`c${i}`))
	}
	carousel.addCard(first31)
	// One duplicate of a held card plus one new card: the
	// unique total is 32, exactly the cap.
	carousel.addCard([cardOf('c0'), cardOf('c31')])
	assert.ok(carousel.build().protoBytes.length > 0)
})

test('HB-982 add.161: the carousel cap still refuses a 33rd unique card', () => {
	const carousel = new CarouselBuilder()
	carousel.setBody('cards')
	const cards = []
	for (let i = 0; i < 32; i += 1) {
		cards.push(cardOf(`c${i}`))
	}
	carousel.addCard(cards)
	assert.throws(
		() => carousel.addCard([cardOf('c32')]),
		(err) => codeOf(err) === 'content/builder-invalid-input'
	)
})

test('HB-982 add.162: table cells take the text gate at add time', () => {
	assert.throws(
		() => new AIRichBuilder().addTable([['', '   ', 'a\0b\u202e']]),
		(err) => codeOf(err) === 'content/builder-invalid-input'
	)
	assert.throws(
		() => new AIRichBuilder().addTable([['x'.repeat(300_000)]]),
		(err) => codeOf(err) === 'content/builder-invalid-input'
	)
	assert.throws(
		() => new AIRichBuilder().addTable([['ok', 'bad\u001b[31m']]),
		(err) => codeOf(err) === 'content/builder-invalid-input'
	)
})

test('HB-982 add.162: suggestions take the text gate at add time', () => {
	assert.throws(
		() => new AIRichBuilder().addSuggest(['x'.repeat(300_000)]),
		(err) => codeOf(err) === 'content/builder-invalid-input'
	)
	assert.throws(
		() => new AIRichBuilder().addSuggest(['   ']),
		(err) => codeOf(err) === 'content/builder-invalid-input'
	)
	assert.throws(
		() => new AIRichBuilder().addSuggest(['tap\u202e here']),
		(err) => codeOf(err) === 'content/builder-invalid-input'
	)
})

test('HB-982 add.162: the rich compiler refuses the same cells and suggestions', () => {
	assert.throws(
		() => compileRichMessage([{ kind: 'table', rows: [['x'.repeat(300_000)]] }]),
		(err) => codeOf(err) === 'content/rich-invalid-primitive'
	)
	assert.throws(
		() => compileRichMessage([{ kind: 'table', rows: [['a\0b']] }]),
		(err) => codeOf(err) === 'content/rich-invalid-primitive'
	)
	assert.throws(
		() => compileRichMessage([{ kind: 'suggestions', suggestions: ['   '] }]),
		(err) => codeOf(err) === 'content/rich-invalid-primitive'
	)
	assert.throws(
		() => compileRichMessage([{ kind: 'suggestions', suggestions: ['x'.repeat(70_000)] }]),
		(err) => codeOf(err) === 'content/rich-invalid-primitive'
	)
})

test('HB-982 add.162 control: ordinary tables and suggestions still build', () => {
	const builder = new AIRichBuilder()
	builder.addText('intro')
	builder.addTable([
		['name', 'value'],
		['alpha', '1']
	])
	builder.addSuggest(['tell me more', 'show examples'])
	const built = builder.build()
	assert.ok(built.protoBytes.length > 0)
	assert.ok(built.deferred.some((entry) => entry.kind === 'table'))
})
