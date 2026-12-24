// fix2374 (HB-1004 addendum 402): lawful symmetric/hash
// material carrying a definitive field still encrypted,
// decrypted, hashed and derived. Each primitive now refuses
// with its own session verdict.

import assert from 'node:assert/strict'
import test from 'node:test'

import { aesGcmDecrypt, aesGcmEncrypt, hkdfSha256, sha256 } from '../dist/esm/kernel/session/crypto.js'

const refused = (value, field = 'error', fieldValue = 'read failed') => {
	const answer = Buffer.from(value)
	answer[field] = fieldValue
	return answer
}
const key = () => Buffer.alloc(32, 7)
const iv = () => Buffer.alloc(12, 3)
const plain = () => Buffer.from('hello world!')
const aad = () => Buffer.from('associated')

test('fix2374: aesGcmEncrypt with definitive key, IV, plaintext or AAD refuses', () => {
	assert.throws(() => aesGcmEncrypt(refused(key()), iv(), plain()), (err) => err.code === 'session/bad-cipher-key')
	assert.throws(() => aesGcmEncrypt(key(), refused(iv(), 'acknowledged', false), plain()), (err) => err.code === 'session/bad-cipher-iv')
	assert.throws(() => aesGcmEncrypt(key(), iv(), refused(plain(), 'errors', [{ message: 'read failed' }])), (err) => err.code === 'session/gcm-encrypt-failed')
	assert.throws(() => aesGcmEncrypt(key(), iv(), plain(), refused(aad())), (err) => err.code === 'session/bad-cipher-aad')
})

test('fix2374: aesGcmDecrypt with definitive key, IV, ciphertext or AAD refuses', () => {
	const ciphertext = aesGcmEncrypt(key(), iv(), plain(), aad())
	assert.throws(() => aesGcmDecrypt(refused(key()), iv(), ciphertext, aad()), (err) => err.code === 'session/bad-cipher-key')
	assert.throws(() => aesGcmDecrypt(key(), refused(iv()), ciphertext, aad()), (err) => err.code === 'session/bad-cipher-iv')
	assert.throws(() => aesGcmDecrypt(key(), iv(), refused(ciphertext, 'acknowledged', false), aad()), (err) => err.code === 'session/gcm-auth-failed')
	assert.throws(() => aesGcmDecrypt(key(), iv(), ciphertext, refused(aad())), (err) => err.code === 'session/bad-cipher-aad')
})

test('fix2374: sha256 and hkdfSha256 with definitive bytes refuse', () => {
	assert.throws(() => sha256(refused(plain())), (err) => err.code === 'session/sha256-failed')
	assert.throws(() => hkdfSha256(refused(key()), iv(), aad()), (err) => err.code === 'session/hkdf-failed')
	assert.throws(() => hkdfSha256(key(), refused(iv(), 'acknowledged', false), aad()), (err) => err.code === 'session/hkdf-failed')
	assert.throws(() => hkdfSha256(key(), iv(), refused(aad(), 'errors', [{ message: 'read failed' }])), (err) => err.code === 'session/hkdf-failed')
})

test('fix2374 control: plain and empty-field material still works', () => {
	const ciphertext = aesGcmEncrypt(key(), iv(), plain(), aad())
	assert.deepEqual(aesGcmDecrypt(key(), iv(), ciphertext, aad()), plain())
	assert.equal(sha256(plain()).length, 32)
	assert.equal(hkdfSha256(key(), iv(), aad()).length, 64)
	const emptyKey = key()
	emptyKey.error = ''
	emptyKey.errors = []
	emptyKey.acknowledged = true
	assert.ok(aesGcmEncrypt(emptyKey, iv(), plain()).length > 0)
})

test('fix2374 contrast: error-only key keeps bad-cipher-key', () => {
	assert.throws(() => aesGcmEncrypt({ error: 'read failed' }, iv(), plain()), (err) => err.code === 'session/bad-cipher-key')
})
