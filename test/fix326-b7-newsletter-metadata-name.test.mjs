// fix326-b7-newsletter-metadata-name — batch 3.0.26
// item 115 (HB-896 addendum 2): metadata fabricated
// name:'' when the payload stated no usable name. The
// name is now omitted like description/invite. Trials
// fail without the fix; the control pins a stated
// name. (Supersedes the fix324 expectation that an
// overlong name surfaces as ''.)

import assert from 'node:assert/strict'
import test from 'node:test'

import { parseNewsletterMetadata } from '../dist/esm/services/newsletter.js'

const CHANNEL = '120363000000000111@newsletter'

test('item 115: a nameless payload omits name instead of fabricating an empty one', () => {
	const metadata = parseNewsletterMetadata({ id: CHANNEL, thread_metadata: { description: { text: 'about' } } })
	assert.equal('name' in metadata, false)
	assert.equal(metadata.description, 'about')
	const overlong = parseNewsletterMetadata({ id: CHANNEL, thread_metadata: { name: { text: 'x'.repeat(5000) } } })
	assert.equal('name' in overlong, false)
})

test('item 115: control — a stated name surfaces', () => {
	const metadata = parseNewsletterMetadata({ id: CHANNEL, thread_metadata: { name: { text: 'Chan' } } })
	assert.equal(metadata.name, 'Chan')
})
