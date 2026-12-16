// fix325-send-builder.test.mjs — batch 3.0.25 SEND
// regressions: HB-1004 addendum 299 (CarouselBuilder
// addCard hostile card escapes), HB-982 addendum 138
// (AIRichBuilder add-time caps). Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { AIRichBuilder, ButtonBuilder, CarouselBuilder } from '../dist/esm/services/message-builder.js'

const makeCard = () =>
	new ButtonBuilder()
		.setBody('card body')
		.addReply('open', 'open-1')
		.setImage('https://example.invalid/card.jpg')
		.toCard()

test('HB-1004 addendum 299: addCard refuses a hostile card structurally', () => {
	const carousel = new CarouselBuilder()
	const hostileCard = {
		get content() {
			throw new TypeError('hostile')
		},
		deferred: []
	}
	assert.throws(() => carousel.addCard([hostileCard]), (error) => error.code === 'content/builder-invalid-input')
})

test('HB-1004 addendum 299: addCard refuses a hostile cards iterator structurally', () => {
	const carousel = new CarouselBuilder()
	const hostile = [makeCard()]
	hostile[Symbol.iterator] = () => {
		throw new TypeError('hostile iterator')
	}
	assert.throws(() => carousel.addCard(hostile), (error) => error.code === 'content/builder-invalid-input')
})

test('HB-1004 addendum 299: a refused addCard leaves the builder usable', () => {
	const carousel = new CarouselBuilder().setBody('carousel')
	const hostileCard = {
		content: { bodyText: 'x', buttons: [] },
		get deferred() {
			throw new TypeError('hostile')
		}
	}
	assert.throws(() => carousel.addCard([hostileCard]), (error) => error.code === 'content/builder-invalid-input')
	carousel.addCard([makeCard()])
	const built = carousel.build()
	assert.ok(built.protoBytes.length > 0, 'the builder still builds after the refusal')
})

test('HB-982 addendum 138: rich primitives are capped at add time', () => {
	const builder = new AIRichBuilder()
	for (let i = 0; i < 64; i += 1) builder.addText(`t${i}`)
	assert.throws(() => builder.addText('one too many'), (error) => error.code === 'content/builder-invalid-input')
	const code = new AIRichBuilder()
	for (let i = 0; i < 64; i += 1) code.addCode('js', `c${i}`)
	assert.throws(() => code.addCode('js', 'x'), (error) => error.code === 'content/builder-invalid-input')
})

test('HB-982 addendum 138: table rows and cells are capped at add time', () => {
	const builder = new AIRichBuilder()
	const rows = Array.from({ length: 257 }, () => ['x'])
	assert.throws(() => builder.addTable(rows), (error) => error.code === 'content/builder-invalid-input')
	const wide = [Array.from({ length: 65 }, () => 'x')]
	assert.throws(() => builder.addTable(wide), (error) => error.code === 'content/builder-invalid-input')
	assert.doesNotThrow(() => builder.addTable([['a', 'b']]))
})

test('HB-982 addendum 138: suggestions are capped at add time', () => {
	const builder = new AIRichBuilder()
	const many = Array.from({ length: 33 }, (_v, i) => `s${i}`)
	assert.throws(() => builder.addSuggest(many), (error) => error.code === 'content/builder-invalid-input')
	assert.doesNotThrow(() => builder.addSuggest(['a']))
})

test('HB-982 addendum 138: the table walk stops at the cap instead of copying the flood', () => {
	const builder = new AIRichBuilder()
	let reads = 0
	const flood = Array.from({ length: 100000 }, () => ['x'])
	const proxy = new Proxy(flood, {
		get(target, prop, receiver) {
			if (typeof prop === 'string' && /^\d+$/.test(prop)) reads += 1
			return Reflect.get(target, prop, receiver)
		}
	})
	assert.throws(() => builder.addTable(proxy), (error) => error.code === 'content/builder-invalid-input')
	assert.ok(reads <= 300, `the walk refused after ${reads} row reads, not the whole flood`)
})
