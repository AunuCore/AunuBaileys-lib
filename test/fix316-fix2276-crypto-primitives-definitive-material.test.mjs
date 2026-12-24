// fix2276 (HB-1004 addendum 398): lawful key material
// carrying a definitive field still ran DH, signing and
// public-key derivation as if the caller had not declared
// it failed. Each primitive now judges its pair record,
// key bytes and data bytes. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	deriveX25519PublicKey,
	ed25519Sign,
	generateEd25519KeyPair,
	generateX25519KeyPair,
	x25519SharedSecret
} from '../dist/esm/kernel/session/crypto.js'

const withDefinitive = (value, field, fieldValue) => {
	if (value instanceof Uint8Array) {
		const answer = Buffer.from(value)
		answer[field] = fieldValue
		return answer
	}
	return { ...value, [field]: fieldValue }
}

const data = () => Buffer.from('sign me')

test('fix2276: deriveX25519PublicKey with definitive private bytes refuses bad-key-material', () => {
	const pair = generateX25519KeyPair()
	for (const [field, value] of [['error', 'read failed'], ['errors', [{ message: 'read failed' }]], ['acknowledged', false]]) {
		assert.throws(
			() => deriveX25519PublicKey(withDefinitive(pair.privateKey, field, value)),
			(err) => err.code === 'session/bad-key-material'
		)
	}
})

test('fix2276: x25519SharedSecret with a definitive own pair record refuses bad-key-material', () => {
	const own = generateX25519KeyPair()
	const peer = generateX25519KeyPair()
	assert.throws(
		() => x25519SharedSecret(withDefinitive(own, 'error', 'read failed'), peer.publicKey),
		(err) => err.code === 'session/bad-key-material'
	)
	assert.throws(
		() => x25519SharedSecret({ ...own, privateKey: withDefinitive(own.privateKey, 'acknowledged', false) }, peer.publicKey),
		(err) => err.code === 'session/bad-key-material'
	)
	assert.throws(
		() => x25519SharedSecret({ ...own, publicKey: withDefinitive(own.publicKey, 'errors', [{ message: 'read failed' }]) }, peer.publicKey),
		(err) => err.code === 'session/bad-key-material'
	)
})

test('fix2276: x25519SharedSecret with definitive peer bytes refuses bad-peer-key', () => {
	const own = generateX25519KeyPair()
	const peer = generateX25519KeyPair()
	assert.throws(
		() => x25519SharedSecret(own, withDefinitive(peer.publicKey, 'error', 'read failed')),
		(err) => err.code === 'session/bad-peer-key'
	)
})

test('fix2276: ed25519Sign with definitive pair, key bytes or data refuses sign-failed', () => {
	const pair = generateEd25519KeyPair()
	assert.throws(() => ed25519Sign(withDefinitive(pair, 'error', 'read failed'), data()), (err) => err.code === 'session/sign-failed')
	assert.throws(
		() => ed25519Sign({ ...pair, privateKey: withDefinitive(pair.privateKey, 'acknowledged', false) }, data()),
		(err) => err.code === 'session/sign-failed'
	)
	assert.throws(
		() => ed25519Sign({ ...pair, publicKey: withDefinitive(pair.publicKey, 'errors', [{ message: 'read failed' }]) }, data()),
		(err) => err.code === 'session/sign-failed'
	)
	assert.throws(
		() => ed25519Sign(pair, withDefinitive(data(), 'error', 'read failed')),
		(err) => err.code === 'session/sign-failed'
	)
})

test('fix2276 control: plain material still derives, agrees and signs', () => {
	const own = generateX25519KeyPair()
	const peer = generateX25519KeyPair()
	assert.equal(deriveX25519PublicKey(own.privateKey).length, 32)
	assert.equal(x25519SharedSecret(own, peer.publicKey).length, 32)
	assert.equal(ed25519Sign(generateEd25519KeyPair(), data()).length, 64)
})

test('fix2276 control: empty definitive fields stay lawful', () => {
	const own = generateX25519KeyPair()
	const peer = generateX25519KeyPair()
	const privateKey = Buffer.from(own.privateKey)
	privateKey.error = ''
	privateKey.errors = []
	privateKey.acknowledged = true
	assert.equal(deriveX25519PublicKey(privateKey).length, 32)
	assert.equal(x25519SharedSecret(own, peer.publicKey).length, 32)
})

test('fix2276 contrast: error-only material keeps its verdicts', () => {
	const own = generateX25519KeyPair()
	assert.throws(() => deriveX25519PublicKey({ error: 'read failed' }), (err) => err.code === 'session/bad-key-material')
	assert.throws(() => x25519SharedSecret(own, { error: 'read failed' }), (err) => err.code === 'session/bad-peer-key')
	assert.throws(() => ed25519Sign({ error: 'read failed' }, data()), (err) => err.code === 'session/sign-failed')
})
