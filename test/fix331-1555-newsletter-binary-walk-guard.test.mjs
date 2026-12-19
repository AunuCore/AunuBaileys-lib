// fix331-1555 — HB-1004 addendum 362: the binary
// newsletter metadata walk probed children raw
// (instanceof / Array.isArray / slice), so a revoked
// child escaped as a raw TypeError, and fragments
// accumulated with no total cap.

import assert from 'node:assert/strict'
import test from 'node:test'

import { decodeBinaryNewsletterMetadata } from '../dist/esm/services/newsletter.js'

const hasCode = (code) => (err) => err && err.code === code

test('fix1555: a revoked child takes the structured verdict, not a raw TypeError', () => {
	const { proxy, revoke } = Proxy.revocable({}, {})
	revoke()
	assert.throws(() => decodeBinaryNewsletterMetadata({ x: proxy }), hasCode('service/invalid-response'))
})

test('fix1555: a revoked array child does not escape raw', () => {
	const { proxy, revoke } = Proxy.revocable([], {})
	revoke()
	assert.throws(() => decodeBinaryNewsletterMetadata([proxy]), hasCode('service/invalid-response'))
})

test('fix1555: an identity stated after hostile siblings still decodes', () => {
	const evil = {}
	Object.defineProperty(evil, 'length', {
		get() {
			throw new Error('boom-length')
		}
	})
	const meta = decodeBinaryNewsletterMetadata({ a: evil, b: '120363000000000000@newsletter' })
	assert.equal(meta.id, '120363000000000000@newsletter')
})

test('fix1555 control: a plain binary payload still decodes', () => {
	const meta = decodeBinaryNewsletterMetadata('{"id":"120363000000000000@newsletter","name":"Bin"}')
	assert.equal(meta.id, '120363000000000000@newsletter')
})
