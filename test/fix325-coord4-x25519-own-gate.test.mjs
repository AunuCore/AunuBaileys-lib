// fix325-coord4-x25519-own-gate.test.mjs — batch 3.0.25
// COORD4 item 298 (HB-1004 addendum 301).
//
// x25519SharedSecret gated only the peer key: a short or
// mismatched own pair surfaced as dh-failed blaming the
// peer's curve point. Own material takes its own verdict
// (bad-key-material) before any DH runs.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { generateX25519KeyPair, x25519SharedSecret } from '../dist/esm/kernel/session/crypto.js'

const isCode = (code) => (err) => err instanceof KernelError && err.code === code

test('item 298 / HB-1004 add. 301: a short own private key is bad-key-material, not dh-failed', () => {
	const own = generateX25519KeyPair()
	const peer = generateX25519KeyPair()
	assert.throws(
		() => x25519SharedSecret({ publicKey: own.publicKey, privateKey: Buffer.alloc(5) }, peer.publicKey),
		isCode('session/bad-key-material')
	)
})

test('item 298 / HB-1004 add. 301: a short own public key is bad-key-material', () => {
	const own = generateX25519KeyPair()
	const peer = generateX25519KeyPair()
	assert.throws(
		() => x25519SharedSecret({ publicKey: Buffer.alloc(5), privateKey: own.privateKey }, peer.publicKey),
		isCode('session/bad-key-material')
	)
})

test('item 298 / HB-1004 add. 301: a mismatched own pair is bad-key-material', () => {
	const own = generateX25519KeyPair()
	const other = generateX25519KeyPair()
	const peer = generateX25519KeyPair()
	assert.throws(
		() => x25519SharedSecret({ publicKey: other.publicKey, privateKey: own.privateKey }, peer.publicKey),
		isCode('session/bad-key-material')
	)
})

test('item 298 control: a genuine pair agrees, and a low-order peer still blames the peer', () => {
	const own = generateX25519KeyPair()
	const peer = generateX25519KeyPair()
	const secret = x25519SharedSecret(own, peer.publicKey)
	assert.equal(secret.length, 32)
	assert.deepEqual(Buffer.from(secret), Buffer.from(x25519SharedSecret(peer, own.publicKey)))
	assert.throws(() => x25519SharedSecret(own, Buffer.alloc(32)), isCode('session/dh-failed'))
})
