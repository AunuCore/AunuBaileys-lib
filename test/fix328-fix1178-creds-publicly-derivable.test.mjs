// fix328-fix1178-creds-publicly-derivable.test.mjs — batch
// 3.0.28 G1 item 12 (HB-974 addendum 70): the creds boundary
// refused the exact all-zero X25519 private key but accepted
// its clamp twins (byte0 in 1..7, byte31 in {0x40,0x80,0xc0})
// and uniform-fill private keys, whose derived public keys
// anyone can compute. normalizePair and requirePairShape
// (snapshot) must refuse the whole publicly derivable family
// for every pair role.

import assert from 'node:assert/strict'
import test from 'node:test'

import { deriveX25519PublicKey, generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { normalizeCredentials, snapshotCredentials } from '../dist/esm/kernel/session/creds.js'

const b64 = (bytes) => Buffer.from(bytes).toString('base64')
const pairRaw = (pair) => ({ public: b64(pair.publicKey), private: b64(pair.privateKey) })
const healthyA = generateX25519KeyPair()
const healthyB = generateX25519KeyPair()
const baseRaw = () => ({ identityKey: pairRaw(healthyA), noiseKey: pairRaw(healthyB), registrationId: 42 })

const verdict = (fn) => {
	try {
		fn()
		return 'ACCEPTED'
	} catch (err) {
		return err && typeof err === 'object' && 'code' in err ? String(err.code) : `RAW:${String(err)}`
	}
}

const twin = (mutate) => {
	const bytes = Buffer.alloc(32)
	mutate(bytes)
	return bytes
}

const DERIVABLE = [
	['clamp-twin byte0=5', twin((b) => { b[0] = 5 })],
	['clamp-twin byte31=0x40', twin((b) => { b[31] = 0x40 })],
	['clamp-twin byte0=7 byte31=0xc0', twin((b) => { b[0] = 7; b[31] = 0xc0 })],
	['uniform-fill 0xff', Buffer.alloc(32, 0xff)],
	['uniform-fill 0x01', Buffer.alloc(32, 0x01)]
]

test('fix1178: normalizeCredentials refuses clamp-twin and uniform-fill private keys in every role', () => {
	for (const [name, priv] of DERIVABLE) {
		const pub = deriveX25519PublicKey(priv)
		for (const role of ['identityKey', 'noiseKey', 'pairingEphemeralKeyPair']) {
			const raw = baseRaw()
			raw[role] = { public: b64(pub), private: b64(priv) }
			assert.equal(verdict(() => normalizeCredentials(raw)), 'session/bad-credentials', `${name} in ${role}`)
		}
	}
})

test('fix1178: snapshotCredentials refuses the same family (rollback source takes the normalize verdict)', () => {
	const creds = normalizeCredentials(baseRaw())
	for (const [name, priv] of DERIVABLE) {
		const pub = deriveX25519PublicKey(priv)
		const forged = { ...creds, identityKey: { publicKey: Buffer.from(pub), privateKey: Buffer.from(priv) } }
		assert.equal(verdict(() => snapshotCredentials(forged)), 'session/bad-credentials', name)
	}
})

test('fix1178: controls — zero still refused, healthy pairs still accepted', () => {
	const zeroPub = deriveX25519PublicKey(Buffer.alloc(32))
	const rawZero = baseRaw()
	rawZero.identityKey = { public: b64(zeroPub), private: b64(Buffer.alloc(32)) }
	assert.equal(verdict(() => normalizeCredentials(rawZero)), 'session/bad-credentials')
	assert.equal(verdict(() => normalizeCredentials(baseRaw())), 'ACCEPTED')
})
