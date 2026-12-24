// fix2373 (HB-1004 addendum 401): lawful asymmetric material
// carrying a definitive field still verified true and signed.
// Verify now answers false and XEdDSA signing refuses
// sign-failed, the verdicts their own paths already take.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	ed25519Sign,
	ed25519Verify,
	generateEd25519KeyPair,
	generateX25519KeyPair,
	xeddsaSign,
	xeddsaVerify
} from '../dist/esm/kernel/session/crypto.js'

const refused = (value, field = 'error', fieldValue = 'read failed') => {
	if (value instanceof Uint8Array) {
		const answer = Buffer.from(value)
		answer[field] = fieldValue
		return answer
	}
	return { ...value, [field]: fieldValue }
}

test('fix2373: ed25519Verify with definitive pub, data or signature answers false', () => {
	const pair = generateEd25519KeyPair()
	const data = Buffer.from('sign me')
	const signature = ed25519Sign(pair, data)
	assert.equal(ed25519Verify(pair.publicKey, data, signature), true)
	assert.equal(ed25519Verify(refused(pair.publicKey), data, signature), false)
	assert.equal(ed25519Verify(pair.publicKey, refused(data, 'acknowledged', false), signature), false)
	assert.equal(ed25519Verify(pair.publicKey, data, refused(signature, 'errors', [{ message: 'read failed' }])), false)
})

test('fix2373: xeddsaVerify with definitive key, message or signature answers false', () => {
	const pair = generateX25519KeyPair()
	const message = Buffer.from('certify me')
	const signature = xeddsaSign(pair, message)
	assert.equal(xeddsaVerify(pair.publicKey, message, signature), true)
	assert.equal(xeddsaVerify(refused(pair.publicKey), message, signature), false)
	assert.equal(xeddsaVerify(pair.publicKey, refused(message, 'acknowledged', false), signature), false)
	assert.equal(xeddsaVerify(pair.publicKey, message, refused(signature)), false)
})

test('fix2373: xeddsaSign with definitive pair, key bytes or message refuses sign-failed', () => {
	const pair = generateX25519KeyPair()
	const message = Buffer.from('certify me')
	assert.equal(xeddsaSign(pair, message).length, 64)
	const signFailed = (err) => err.code === 'session/sign-failed'
	assert.throws(() => xeddsaSign(refused(pair), message), signFailed)
	assert.throws(() => xeddsaSign({ ...pair, privateKey: refused(pair.privateKey, 'acknowledged', false) }, message), signFailed)
	assert.throws(() => xeddsaSign({ ...pair, publicKey: refused(pair.publicKey, 'errors', [{ message: 'read failed' }]) }, message), signFailed)
	assert.throws(() => xeddsaSign(pair, refused(message)), signFailed)
})

test('fix2373 control: empty definitive fields stay lawful', () => {
	const pair = generateEd25519KeyPair()
	const data = Buffer.from('sign me')
	const signature = ed25519Sign(pair, data)
	const pub = Buffer.from(pair.publicKey)
	pub.error = ''
	pub.errors = []
	pub.acknowledged = true
	assert.equal(ed25519Verify(pub, data, signature), true)
})

test('fix2373 contrast: error-only material keeps its verdicts', () => {
	const data = Buffer.from('sign me')
	assert.equal(ed25519Verify({ error: 'read failed' }, data, Buffer.alloc(64)), false)
	assert.throws(() => xeddsaSign({ error: 'read failed' }, data), (err) => err.code === 'session/sign-failed')
})
