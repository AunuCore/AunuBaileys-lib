// fix2292 (HB-729 addendum 63): lawful jpegThumbnail bytes
// carrying a definitive refusal field still built a social
// preview proto. The thumbnail now refuses
// content/social-preview-invalid-input, the error-only
// verdict; empty refusal fields stay lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildSocialPreview } from '../dist/esm/services/link-preview.js'

// SOI + SOF0 (16x16) + EOI: a frame the in-tree SOF walk proves.
const THUMBNAIL = new Uint8Array([
	0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x10, 0x00, 0x10, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9
])
const hasCode = (code) => (err) => err && err.code === code
const build = (jpegThumbnail) => buildSocialPreview({ text: 'Lihat ini https://example.com/produk', url: 'https://example.com/produk', title: 'Produk', jpegThumbnail })
const withRefusal = (bytes, refusal) => Object.assign(new Uint8Array(bytes), refusal)

test('fix2292 control: clean and empty-refusal thumbnail bytes build', () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		const built = build(withRefusal(THUMBNAIL, refusal))
		assert.equal(built.content.extendedText.jpegThumbnail.length, THUMBNAIL.length)
		assert.ok(built.protoBytes.length > THUMBNAIL.length)
	}
})

test('fix2292: definitive thumbnail bytes refuse', () => {
	for (const refusal of [{ error: 'read failed' }, { acknowledged: false }, { errors: [{ message: 'read failed' }] }]) {
		assert.throws(() => build(withRefusal(THUMBNAIL, refusal)), hasCode('content/social-preview-invalid-input'))
	}
})

test('fix2292 contrast: error-only thumbnail keeps the invalid-input verdict', () => {
	assert.throws(() => build({ error: 'read failed' }), hasCode('content/social-preview-invalid-input'))
})
