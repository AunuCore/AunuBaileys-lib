// fix328-fix1179 — batch 3.0.28 item 13 (HB-974 addendum 71):
// the creds boundary refused only all-ZERO symmetric
// secrets, so an advSecretKey or app-state keyData filled
// with one repeated byte (0xff x32) — the same public
// constant — crossed normalize and snapshot and
// persisted. Symmetric secrets now refuse every
// uniform fill at both boundaries. Trials fail without
// the fix; controls pin the zero refusal and healthy
// patterned secrets.

import assert from 'node:assert/strict'
import test from 'node:test'

import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { normalizeCredentials, snapshotCredentials } from '../dist/esm/kernel/session/creds.js'
import { SessionError } from '../dist/esm/kernel/errors.js'

const b64 = (bytes) => Buffer.from(bytes).toString('base64')
const pairRaw = (pair) => ({ public: b64(pair.publicKey), private: b64(pair.privateKey) })
const baseRaw = () => ({
	identityKey: pairRaw(generateX25519KeyPair()),
	noiseKey: pairRaw(generateX25519KeyPair()),
	registrationId: 42
})
const patterned = (seed) => Buffer.from(Array.from({ length: 32 }, (_, index) => (seed + index * 7) % 251))
const badCredentials = (error) => error instanceof SessionError && error.code === 'session/bad-credentials'

test('fix1179: uniform-fill advSecretKey refuses at normalize', () => {
	for (const fill of [0xff, 0x01, 0x07]) {
		const raw = baseRaw()
		raw.advSecretKey = Buffer.alloc(32, fill)
		assert.throws(() => normalizeCredentials(raw), badCredentials)
	}
})

test('fix1179: uniform-fill app-state keyData refuses at normalize', () => {
	for (const fill of [0xff, 0x01]) {
		const raw = baseRaw()
		raw.appStateSyncKeys = [{ keyId: b64(Buffer.from([1, 2, 3])), keyData: b64(Buffer.alloc(32, fill)) }]
		assert.throws(() => normalizeCredentials(raw), badCredentials)
	}
})

test('fix1179: uniform-fill secrets refuse at the snapshot boundary', () => {
	const creds = normalizeCredentials(baseRaw())
	assert.throws(() => snapshotCredentials({ ...creds, advSecretKey: Buffer.alloc(32, 0xff) }), badCredentials)
	assert.throws(
		() =>
			snapshotCredentials({
				...creds,
				appStateSyncKeys: [{ keyId: b64(Buffer.from([1, 2, 3])), keyData: b64(Buffer.alloc(32, 0x01)) }]
			}),
		badCredentials
	)
})

test('fix1179 controls: zero still refuses and patterned secrets pass', () => {
	const zeroAdv = baseRaw()
	zeroAdv.advSecretKey = Buffer.alloc(32)
	assert.throws(() => normalizeCredentials(zeroAdv), badCredentials)
	const healthy = baseRaw()
	healthy.advSecretKey = patterned(3)
	healthy.appStateSyncKeys = [{ keyId: b64(Buffer.from([1, 2, 3])), keyData: b64(patterned(11)) }]
	const creds = normalizeCredentials(healthy)
	assert.equal(creds.advSecretKey.length, 32)
	assert.equal(snapshotCredentials(creds).advSecretKey.length, 32)
})
