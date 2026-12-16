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
	const result = buildSocialPreview({
		text: 'see https://example.com/page',
		url: 'https://example.com/page',
		title: 'Example',
		jpegThumbnail: new Uint8Array([0xff, 0xd8, 0xff])
	})
	assert.equal(result.content.extendedText.matchedText, 'https://example.com/page')
	assert.deepEqual([...result.content.extendedText.jpegThumbnail], [0xff, 0xd8, 0xff])
})
