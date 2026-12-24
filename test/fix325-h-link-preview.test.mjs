// fix325-h-link-preview.test.mjs — batch 3.0.25
// item 39 (HB-1004 addendum 282): the link-preview
// shape probes were bare instanceof — a getter
// throwing a revoked proxy made the probe itself
// throw a raw TypeError in place of the structured
// verdict. The probes are now guarded. Trials fail
// without the fix; controls pin honest inputs.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildSocialPreview } from '../dist/esm/services/link-preview.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

const revokedProxy = () => {
	const { proxy, revoke } = Proxy.revocable({}, {})
	revoke()
	return proxy
}

test('item 39: a getter throwing a revoked proxy takes the structured verdict', () => {
	const input = {
		text: 'see https://example.com/page',
		url: 'https://example.com/page',
		get jpegThumbnail() {
			throw revokedProxy()
		}
	}
	assert.throws(() => buildSocialPreview(input), hasCode('content/social-preview-invalid-input'))
})

test('item 39: a revoked-proxy thumbnail takes the structured verdict', () => {
	assert.throws(
		() =>
			buildSocialPreview({
				text: 'see https://example.com/page',
				url: 'https://example.com/page',
				jpegThumbnail: revokedProxy()
			}),
		hasCode('content/social-preview-invalid-input')
	)
})

test('item 39 control: an honest preview still builds', () => {
	// fix2122 (batch 3.1.4): a jpegThumbnail must prove a
	// readable JPEG frame, so the control carries a real
	// SOI + SOF0 (16x16) + EOI thumbnail, not bare SOI bytes.
	const jpegThumbnail = new Uint8Array([
		0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x10, 0x00, 0x10, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9
	])
	const result = buildSocialPreview({
		text: 'see https://example.com/page',
		url: 'https://example.com/page',
		title: 'Example',
		jpegThumbnail
	})
	assert.equal(result.content.extendedText.matchedText, 'https://example.com/page')
	assert.deepEqual([...result.content.extendedText.jpegThumbnail], [...jpegThumbnail])
})
