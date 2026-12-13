// fix321-carousel-deferred-snapshot.test.mjs — batch 3.0.21
// item 100 (HB-1004 addendum 192): CarouselBuilder.build()
// pushed the stored deferred entries themselves into the
// result, so a caller mutating a built result's deferred
// reason rewrote the next build of the same carousel — the
// content snapshot (addendum 55) never covered the deferred
// facet. Trials fail without the fix.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ButtonBuilder, CarouselBuilder } from '../dist/esm/services/message-builder.js'

const mkCarousel = () => {
	const card = new ButtonBuilder().setImage('https://example.com/card1.jpg').setBody('First card').addReply('Select', 'card_1').toCard()
	return new CarouselBuilder().setBody('Choose one.').addCard([card])
}

test('item 100: mutating a built deferred entry does not rewrite the next build', () => {
	const carousel = mkCarousel()
	const build1 = carousel.build()
	assert.ok(build1.deferred.length > 0, 'the image header facet is deferred')
	const originalReason = build1.deferred[0].reason

	build1.deferred[0].reason = 'MUTATED-BY-CALLER'
	build1.deferred[0].kind = 'mutated'
	build1.deferred.push({ index: 99, kind: 'injected', reason: 'injected' })

	const build2 = carousel.build()
	assert.equal(build2.deferred[0].reason, originalReason)
	assert.notEqual(build2.deferred[0].kind, 'mutated')
	assert.equal(build2.deferred.length, build1.deferred.length - 1)
	assert.notEqual(build2.deferred[0], build1.deferred[0], 'each build hands out its own entries')
})

test('item 100 controls: repeated builds stay identical, content snapshot intact', () => {
	const carousel = mkCarousel()
	const build1 = carousel.build()
	const build2 = carousel.build()
	assert.deepEqual(build2.deferred, build1.deferred)
	assert.deepEqual(build2.protoBytes, build1.protoBytes)

	// The addendum 55 content snapshot still holds.
	build1.content.interactive.cards[0].bodyText = 'MUTATED'
	const build3 = carousel.build()
	assert.notEqual(build3.content.interactive.cards[0].bodyText, 'MUTATED')
	assert.deepEqual(build3.protoBytes, build1.protoBytes)
})
