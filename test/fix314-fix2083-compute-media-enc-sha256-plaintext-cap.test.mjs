// fix2083 (HB-957 addendum 11): computeMediaEncSha256 capped
// neither the plaintext length nor the work it triggers — an
// oversize plaintext was copied, encrypted and hashed whole in
// one synchronous call. Past the 1 GiB upload ceiling it now
// refuses service/invalid-request before any of that work.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { computeMediaEncSha256 } from '../dist/esm/services/media.js'

const KEY = new Uint8Array(32).fill(7)

test('fix2083: a plaintext past the upload ceiling refuses before encrypting', () => {
	assert.throws(
		() => computeMediaEncSha256(KEY, 'image', new Uint8Array(1024 * 1024 * 1024 + 1)),
		(err) => err && err.code === 'service/invalid-request'
	)
})

test('fix2083 control: an ordinary plaintext still hashes to 32 bytes', () => {
	const hash = computeMediaEncSha256(KEY, 'image', new Uint8Array([1, 2, 3]))
	assert.equal(hash.length, 32)
})
