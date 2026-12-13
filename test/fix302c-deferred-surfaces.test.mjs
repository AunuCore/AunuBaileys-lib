// FASE C audit fix (3.0.2): three deferred-surface silent drops found by
// the silent-drop audit —
//  FLAG-1 rich-menu: header image + carousel cards were claimed as
//    "validated, then reported in deferred[]" but had no spec surface
//    at all, so JS callers' facets vanished silently.
//  FLAG-2 quiz-poll: hideVoter/canAddOption non-boolean truthy values
//    were silently coerced to false (a hidden-voter intent could be
//    lost without a signal).
//  FLAG-3 photo-reactions: distinct stickers past the recorded cap of
//    30 were silently truncated.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import {
	MAX_RICH_MENU_CARDS,
	PhotoReactions,
	RichMenuBuilder,
	buildQuizPoll,
	buildRichMenu
} from '../dist/esm/services/index.js'

const isCode = (code) => (err) => err?.code === code

// Structurally valid VP8L container (HB-1037 addenda 2–3);
// distinctWebp varies a VP8L payload tail byte, keeping the
// container coherent while changing the sticker identity.
const WEBP = Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex')
const distinctWebp = (n) => {
	const bytes = Buffer.from(WEBP)
	bytes[bytes.length - 1] = n
	return bytes
}

test('FLAG-1: header image is validated and reported deferred, never encoded', () => {
	const base = buildRichMenu({ body: { title: 'Pilih', buttons: ['A'] } })
	const withImage = buildRichMenu({
		header: { title: 'Halo', imageUrl: 'https://example.com/h.png' },
		body: { title: 'Pilih', buttons: ['A'] }
	})
	assert.ok(withImage.deferred.some((entry) => entry.kind === 'headerImage' && entry.index === -1))
	// The facet has no recorded wire home: the encoded card must carry
	// nothing extra for it — same header title bytes as an image-less
	// menu with the same title.
	const plain = buildRichMenu({ header: { title: 'Halo' }, body: { title: 'Pilih', buttons: ['A'] } })
	assert.deepEqual(Buffer.from(withImage.protoBytes), Buffer.from(plain.protoBytes))
	assert.equal(base.deferred.length, 0)
	assert.throws(
		() => buildRichMenu({ header: { imageUrl: 'bukan url' }, body: { title: 'Pilih', buttons: ['A'] } }),
		isCode('content/rich-menu-invalid-spec')
	)
})

test('FLAG-1: carousel cards are validated per entry and reported deferred with their index', () => {
	const built = buildRichMenu({ body: { title: 'Pilih', buttons: ['A'] }, cards: [{ title: 'Satu' }, { title: 'Dua' }] })
	const cardEntries = built.deferred.filter((entry) => entry.kind === 'carouselCard')
	assert.deepEqual(cardEntries.map((entry) => entry.index), [0, 1])
	assert.throws(
		() => buildRichMenu({ body: { title: 'Pilih', buttons: ['A'] }, cards: ['bukan record'] }),
		isCode('content/rich-menu-invalid-spec')
	)
	assert.throws(
		() => buildRichMenu({ body: { title: 'Pilih', buttons: ['A'] }, cards: Array.from({ length: MAX_RICH_MENU_CARDS + 1 }, () => ({})) }),
		isCode('content/rich-menu-invalid-spec')
	)
	const viaBuilder = new RichMenuBuilder()
		.setBody({ title: 'Pilih', buttons: ['A'] })
		.setCards([{ title: 'Satu' }])
		.build()
	assert.equal(viaBuilder.deferred.filter((entry) => entry.kind === 'carouselCard').length, 1)
})

test('FLAG-2: quiz flags reject non-boolean values instead of coercing them to false', () => {
	assert.throws(
		() => buildQuizPoll({ name: 'Kuis', values: ['a', 'b'], hideVoter: 'yes' }),
		isCode('runtime/quiz-invalid-input')
	)
	assert.throws(
		() => buildQuizPoll({ name: 'Kuis', values: ['a', 'b'], canAddOption: 1 }),
		isCode('runtime/quiz-invalid-input')
	)
	const hidden = buildQuizPoll({ name: 'Kuis', values: ['a', 'b'], hideVoter: true })
	assert.equal(hidden.hideVoters, true)
	assert.equal(hidden.canAddOption, false)
	const plain = buildQuizPoll({ name: 'Kuis', values: ['a', 'b'] })
	assert.equal(plain.hideVoters, false)
	assert.equal(plain.canAddOption, false)
})

test('FLAG-3: more distinct stickers than the recorded cap is a structured refusal, not a silent truncation', async () => {
	const reactions = new PhotoReactions({
		upload: async (bytes) => ({ url: 'https://mmg.whatsapp.net/x', mimetype: 'image/webp', fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()), mediaKey: new Uint8Array(32) }),
		send: async () => {},
		sleep: async () => {}
	})
	const key = { chat: '123@g.us', id: 'TARGET' }
	const tooMany = Array.from({ length: 31 }, (_, i) => distinctWebp(i + 1))
	await assert.rejects(() => reactions.sendStickerReaction(key, tooMany), isCode('runtime/photo-reaction-too-many-stickers'))
	const atCap = Array.from({ length: 30 }, (_, i) => distinctWebp(i + 1))
	const sent = await reactions.sendStickerReaction(key, atCap, { count: 1 })
	assert.equal(sent, 1)
	reactions.dispose()
})
