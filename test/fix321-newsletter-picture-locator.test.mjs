// fix321-newsletter-picture-locator.test.mjs — batch 3.0.21 item 79
// HB-878 addendum 24: newsletter metadata surfaced pictureDirectPath
// and pictureId verbatim — a traversal path and 100k locators
// reached the host with no downloader gate. The direct path now
// surfaces only when the media direct-path predicate accepts it,
// and the picture id only as a clean identifier; anything else is
// omitted like every other unbound field in this parser.

import assert from 'node:assert/strict'
import test from 'node:test'

import { parseNewsletterMetadata } from '../dist/esm/services/newsletter.js'

const withPicture = (picture) => parseNewsletterMetadata({ id: '120363111@newsletter', picture })

test('HB-878 add. 24: a traversal direct path is omitted, not surfaced', () => {
	const metadata = withPicture({ direct_path: '/v/../../etc/passwd', id: 'pic1' })
	assert.equal(metadata.pictureDirectPath, undefined)
	assert.equal(metadata.pictureId, 'pic1')
})

test('HB-878 add. 24: overlong locators are omitted', () => {
	const metadata = withPicture({ direct_path: `/${'x'.repeat(100_000)}`, id: 'p'.repeat(100_000) })
	assert.equal(metadata.pictureDirectPath, undefined)
	assert.equal(metadata.pictureId, undefined)
})

test('HB-878 add. 24: a control-bearing picture id is omitted', () => {
	const metadata = withPicture({ direct_path: '/v/t61/pic.jpg', id: 'pic\u00071' })
	assert.equal(metadata.pictureDirectPath, '/v/t61/pic.jpg')
	assert.equal(metadata.pictureId, undefined)
})

test('HB-878 add. 24: a valid picture surfaces whole (control)', () => {
	const metadata = withPicture({ direct_path: '/v/t61.24694-24/abc.jpg', id: 'pic-42' })
	assert.equal(metadata.pictureDirectPath, '/v/t61.24694-24/abc.jpg')
	assert.equal(metadata.pictureId, 'pic-42')
	const camel = withPicture({ directPath: '/v/t61/abc.jpg', id: 'pic-43' })
	assert.equal(camel.pictureDirectPath, '/v/t61/abc.jpg')
})
