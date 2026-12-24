// fix2233 (HB-957 addendum 16): computeMediaEncSha256
// minted a descriptor hash from a media key or plaintext
// carrying a definitive refusal field. Both now refuse
// service/invalid-request; empty refusal fields stay
// lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { computeMediaEncSha256 } from '../dist/esm/services/media.js'

const KEY = new Uint8Array(32).fill(9)
const PLAIN = new TextEncoder().encode('hello-media-plain')
const withRefusal = (bytes, refusal) => {
	const refused = new Uint8Array(bytes)
	Object.assign(refused, refusal)
	return refused
}
const hasCode = (code) => (err) => err && err.code === code

for (const [label, mediaKey, plaintext] of [
	['media-key-error', withRefusal(KEY, { error: 'read failed' }), PLAIN],
	['plaintext-acknowledged-false', KEY, withRefusal(PLAIN, { acknowledged: false })],
	['plaintext-errors-envelope', KEY, withRefusal(PLAIN, { errors: [{ message: 'read failed' }] })]
]) {
	test(`fix2233: computeMediaEncSha256 with ${label} refuses invalid-request`, () => {
		assert.throws(() => computeMediaEncSha256(mediaKey, 'image', plaintext), hasCode('service/invalid-request'))
	})
}

test('fix2233 contrast: error-only key and plaintext keep the invalid-request verdict', () => {
	assert.throws(() => computeMediaEncSha256({ error: 'read failed' }, 'image', PLAIN), hasCode('service/invalid-request'))
	assert.throws(() => computeMediaEncSha256(KEY, 'image', { error: 'read failed' }), hasCode('service/invalid-request'))
})

test('fix2233 control: clean and empty-refusal inputs still mint the same hash', () => {
	const expected = computeMediaEncSha256(KEY, 'image', PLAIN)
	assert.equal(expected.length, 32)
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }]) {
		assert.deepEqual(computeMediaEncSha256(withRefusal(KEY, refusal), 'image', withRefusal(PLAIN, refusal)), expected)
	}
})
