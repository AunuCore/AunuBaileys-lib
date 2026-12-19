// Fix 3.0.25 coordinator regression tests — HB-795
// addendum 58 (item 303, SECURITY): an advSecretKey
// byte-equal to a private key passed both creds
// boundaries and was published base64 in the pairing
// QR's fourth segment. Both boundaries now refuse
// adv/private byte-equality for identity, noise, and
// pairing-ephemeral keys. Fully offline.

import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'

import { normalizeCredentials, snapshotCredentials } from '../dist/esm/kernel/session/creds.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'

const pair = () => {
	const generated = generateX25519KeyPair()
	return { public: generated.publicKey, private: generated.privateKey }
}

const validRaw = (extra = {}) => ({
	identityKey: pair(),
	noiseKey: pair(),
	registrationId: 4242,
	me: { id: '628111@s.whatsapp.net' },
	...extra
})

const badCreds = (err) => err && err.code === 'session/bad-credentials'

test('HB-795 add. 58: normalize refuses an adv secret equal to the identity private key', () => {
	const raw = validRaw()
	raw.advSecretKey = raw.identityKey.private
	assert.throws(() => normalizeCredentials(raw), badCreds)
})

test('HB-795 add. 58: normalize refuses an adv secret equal to the noise private key', () => {
	const raw = validRaw()
	raw.advSecretKey = raw.noiseKey.private
	assert.throws(() => normalizeCredentials(raw), badCreds)
})

test('HB-795 add. 58: normalize refuses an adv secret equal to the pairing-ephemeral private key', () => {
	// Batch 3.0.32 integration (HB-974 addendum 85): the
	// ephemeral carries its pairingCode so the refusal
	// below is the adv/private equality, not provisional
	// coherence.
	const raw = validRaw({ pairingCode: 'ABCD1234', pairingEphemeralKeyPair: pair() })
	raw.advSecretKey = raw.pairingEphemeralKeyPair.private
	assert.throws(() => normalizeCredentials(raw), badCreds)
})

test('HB-795 add. 58: snapshot refuses an adv secret equal to a private key', () => {
	const creds = normalizeCredentials(validRaw({ advSecretKey: randomBytes(32) }))
	assert.throws(() => snapshotCredentials({ ...creds, advSecretKey: creds.identityKey.privateKey }), badCreds)
	assert.throws(() => snapshotCredentials({ ...creds, advSecretKey: creds.noiseKey.privateKey }), badCreds)
})

test('HB-795 add. 58 control: an independent adv secret passes both boundaries', () => {
	// Batch 3.0.32 integration (HB-974 addendum 85): the
	// control's ephemeral is paired with its code — an
	// ephemeral alone beside the `me` is an incomplete
	// provisional set and refuses at coherence.
	const creds = normalizeCredentials(validRaw({ advSecretKey: randomBytes(32), pairingCode: 'ABCD1234', pairingEphemeralKeyPair: pair() }))
	const snapped = snapshotCredentials(creds)
	assert.equal(snapped.advSecretKey.length, 32)
})
