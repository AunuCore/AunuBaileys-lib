// fix331-1554 — HB-1004 addendum 361: parseNewsletterMetadata
// read its binary gate raw (instanceof + tag), so a
// revoked proxy or a throwing tag getter escaped raw
// before the guarded snapshot ran.

import assert from 'node:assert/strict'
import test from 'node:test'

import { parseNewsletterMetadata } from '../dist/esm/services/newsletter.js'

const hasCode = (code) => (err) => err && err.code === code

test('fix1554: a throwing tag getter takes the structured verdict', () => {
	const evil = {}
	Object.defineProperty(evil, 'tag', {
		get() {
			throw new Error('boom-nl-tag')
		}
	})
	assert.throws(() => parseNewsletterMetadata(evil), hasCode('service/invalid-response'))
})

test('fix1554: a revoked proxy takes the structured verdict', () => {
	const { proxy, revoke } = Proxy.revocable({}, {})
	revoke()
	assert.throws(() => parseNewsletterMetadata(proxy), hasCode('service/invalid-response'))
})

test('fix1554 control: an ordinary metadata record still parses', () => {
	const meta = parseNewsletterMetadata({ id: '120363000000000000@newsletter', name: 'Chan' })
	assert.equal(meta.id, '120363000000000000@newsletter')
	assert.equal(meta.name, 'Chan')
})

test('fix1554 control: a binary node still takes the binary decoder', () => {
	const meta = parseNewsletterMetadata({ tag: 'newsletter', attrs: {}, content: '120363000000000000@newsletter' })
	assert.equal(meta.id, '120363000000000000@newsletter')
})
