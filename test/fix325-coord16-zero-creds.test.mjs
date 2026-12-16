// Fix 3.0.25 COORD16 regression tests — HB-974
// addendum 58 (item 420, SECURITY): all-zero key material
// crossed both creds boundaries and persisted — an
// app-state keyData of 32 zero bytes derives public
// working keys, a zero advSecretKey is a known pairing
// secret, and a consistent X25519 pair with a zero
// private key clamps to a public scalar. Both boundaries
// now refuse all-zero keyData, advSecretKey, and private
// keys with session/bad-credentials. Fully offline.

import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'

import { normalizeCredentials, snapshotCredentials } from '../dist/esm/kernel/session/creds.js'
import { deriveX25519PublicKey, generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'

const pair = () => {
	const generated = generateX25519KeyPair()
	return { public: generated.publicKey, private: generated.privateKey }
}

const zeroPair = () => {
	const privateKey = Buffer.alloc(32)
	return { public: deriveX25519PublicKey(privateKey), private: privateKey }
}

const validRaw = (extra = {}) => ({
	identityKey: pair(),
	noiseKey: pair(),
	registrationId: 4242,
	me: { id: '628111@s.whatsapp.net' },
	...extra
})

const badCreds = (err) => err && err.code === 'session/bad-credentials'

const keyRecord = (keyData, idByte = 1) => ({
	keyId: Buffer.from([idByte]).toString('base64'),
	keyData: keyData.toString('base64')
})

test('HB-974 add. 58: normalize refuses an all-zero app-state keyData', () => {
	assert.throws(() => normalizeCredentials(validRaw({ appStateSyncKeys: [keyRecord(Buffer.alloc(32))] })), badCreds)
})

test('HB-974 add. 58: snapshot refuses an all-zero app-state keyData', () => {
	const creds = normalizeCredentials(validRaw({ appStateSyncKeys: [keyRecord(randomBytes(32))] }))
	assert.throws(
		() => snapshotCredentials({ ...creds, appStateSyncKeys: [keyRecord(Buffer.alloc(32))] }),
		badCreds
	)
})

test('HB-974 add. 58: normalize refuses an all-zero advSecretKey in bytes and base64 form', () => {
	assert.throws(() => normalizeCredentials(validRaw({ advSecretKey: Buffer.alloc(32) })), badCreds)
	assert.throws(() => normalizeCredentials(validRaw({ advSecretKey: Buffer.alloc(32).toString('base64') })), badCreds)
})

test('HB-974 add. 58: snapshot refuses an all-zero advSecretKey', () => {
	const creds = normalizeCredentials(validRaw({ advSecretKey: randomBytes(32) }))
	assert.throws(() => snapshotCredentials({ ...creds, advSecretKey: Buffer.alloc(32) }), badCreds)
})

test('HB-974 add. 58: normalize refuses a consistent zero-private identity pair', () => {
	const raw = validRaw()
	raw.identityKey = zeroPair()
	assert.throws(() => normalizeCredentials(raw), badCreds)
})

test('HB-974 add. 58: normalize refuses zero-private noise and pairing-ephemeral pairs', () => {
	const noiseRaw = validRaw()
	noiseRaw.noiseKey = zeroPair()
	assert.throws(() => normalizeCredentials(noiseRaw), badCreds)
	assert.throws(() => normalizeCredentials(validRaw({ pairingEphemeralKeyPair: zeroPair() })), badCreds)
})

test('HB-974 add. 58: snapshot refuses a consistent zero-private pair', () => {
	const creds = normalizeCredentials(validRaw())
	const zero = zeroPair()
	assert.throws(
		() => snapshotCredentials({ ...creds, identityKey: { publicKey: zero.public, privateKey: zero.private } }),
		badCreds
	)
	assert.throws(
		() => snapshotCredentials({ ...creds, pairingEphemeralKeyPair: { publicKey: zero.public, privateKey: zero.private } }),
		badCreds
	)
})

test('HB-974 add. 58 control: near-zero and healthy material passes both boundaries', () => {
	const nearZeroPrivate = Buffer.alloc(32)
	nearZeroPrivate[31] = 1
	const nearZeroPair = { public: deriveX25519PublicKey(nearZeroPrivate), private: nearZeroPrivate }
	const nearZeroKeyData = Buffer.alloc(32)
	nearZeroKeyData[0] = 1
	const nearZeroAdv = Buffer.alloc(32)
	nearZeroAdv[17] = 1
	const raw = validRaw({
		advSecretKey: nearZeroAdv,
		appStateSyncKeys: [keyRecord(nearZeroKeyData, 1), keyRecord(randomBytes(32), 2)]
	})
	raw.identityKey = nearZeroPair
	const creds = normalizeCredentials(raw)
	const snapped = snapshotCredentials(creds)
	assert.equal(snapped.appStateSyncKeys.length, 2)
	assert.equal(snapped.advSecretKey.length, 32)
})
