// fix321-link-preview-thumbnail-proxy.test.mjs — batch 3.0.21
// item 16 (HB-1004 addendum 177): a Proxy-wrapped thumbnail
// passed instanceof in buildSocialPreview and then threw a
// raw TypeError from the plain .length read out of the
// public API. The chats surface closed this shape with an
// intrinsic byte copy (addendum 151); link-preview was the
// residue. Trials fail without the fix.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildSocialPreview } from '../dist/esm/services/link-preview.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
// Fixture amendment (fix2122): SOI + EOI alone no longer
// encodes — the thumbnail must prove a readable JPEG frame,
// so this is a real SOI + SOF0 (16x16) + EOI frame.
const JPEG = new Uint8Array([
	0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x10, 0x00, 0x10, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9
])
const input = (jpegThumbnail) => ({ text: 'see', url: 'https://example.com/page', jpegThumbnail })

test('item 16: a Proxy-wrapped thumbnail meets the structured verdict, not a raw TypeError', () => {
	const proxied = new Proxy(new Uint8Array(JPEG), {})
	assert.throws(() => buildSocialPreview(input(proxied)), hasCode('content/social-preview-invalid-input'))
})

test('item 16 controls: real thumbnails build; empty and oversize thumbnails refuse structured', () => {
	const built = buildSocialPreview(input(new Uint8Array(JPEG)))
	assert.deepEqual(built.content.extendedText.jpegThumbnail, JPEG)
	assert.ok(built.protoBytes.length > 0)

	// The built copy is the builder's own: mutating the caller's
	// buffer after the build does not rewrite the content.
	const caller = new Uint8Array(JPEG)
	const built2 = buildSocialPreview(input(caller))
	caller[0] = 0x00
	assert.deepEqual(built2.content.extendedText.jpegThumbnail, JPEG)

	assert.throws(() => buildSocialPreview(input(new Uint8Array(0))), hasCode('content/social-preview-invalid-input'))
	assert.throws(() => buildSocialPreview(input('not-bytes')), hasCode('content/social-preview-invalid-input'))
	assert.throws(() => buildSocialPreview(input(new Uint8Array(1024 * 1024 + 1))), hasCode('content/social-preview-invalid-input'))
})
