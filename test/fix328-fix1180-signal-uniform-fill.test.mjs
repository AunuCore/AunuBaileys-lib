// fix328-fix1180-signal-uniform-fill.test.mjs — batch 3.0.28
// G1 item 14 (HB-974 addendum 72): the signal boundary's
// publicly-derivable predicate covered only the clamp-zero
// family, so a uniform-fill private key (0xff x32, 0x01 x32)
// passed the pair proof with its own derived public key and
// was stored and loaded back as a healthy identity.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SignalError } from '../dist/esm/kernel/errors.js'
import { deriveX25519PublicKey, generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { InMemorySignalStore } from '../dist/esm/signal/memory-store.js'
import { isKeyPairConsistent, isPubliclyDerivablePrivateKey } from '../dist/esm/signal/signal-store.js'

const prefixed = (pub) => Buffer.concat([Buffer.from([5]), pub])

const codeOf = async (fn) => {
	try {
		await fn()
		return 'NO-THROW'
	} catch (err) {
		return err instanceof SignalError ? err.code : `RAW:${String(err)}`
	}
}

test('fix1180: uniform-fill private keys are publicly derivable and fail the pair proof', () => {
	for (const fill of [0xff, 0x01, 0x42]) {
		const priv = Buffer.alloc(32, fill)
		assert.equal(isPubliclyDerivablePrivateKey(priv), true, `fill 0x${fill.toString(16)}`)
		assert.equal(isKeyPairConsistent(prefixed(deriveX25519PublicKey(priv)), priv), false, `fill 0x${fill.toString(16)} pair proof`)
	}
})

test('fix1180: the memory store refuses uniform-fill identity and pre-key material', async () => {
	const store = new InMemorySignalStore()
	for (const fill of [0xff, 0x01]) {
		const priv = Buffer.alloc(32, fill)
		const pub = prefixed(deriveX25519PublicKey(priv))
		assert.notEqual(await codeOf(() => store.saveIdentity({ publicKey: pub, privateKey: priv })), 'NO-THROW', `identity fill 0x${fill.toString(16)}`)
		assert.notEqual(await codeOf(() => store.savePreKey({ keyId: 7, keyPair: { publicKey: pub, privateKey: priv } })), 'NO-THROW', `prekey fill 0x${fill.toString(16)}`)
	}
})

test('fix1180: controls — clamp twins still refused, healthy pairs still accepted', async () => {
	const twin = Buffer.alloc(32)
	twin[0] = 5
	assert.equal(isPubliclyDerivablePrivateKey(twin), true)
	const healthy = generateX25519KeyPair()
	assert.equal(isPubliclyDerivablePrivateKey(healthy.privateKey), false)
	assert.equal(isKeyPairConsistent(prefixed(healthy.publicKey), healthy.privateKey), true)
	const store = new InMemorySignalStore()
	assert.equal(await codeOf(() => store.saveIdentity({ publicKey: prefixed(healthy.publicKey), privateKey: healthy.privateKey })), 'NO-THROW')
})
