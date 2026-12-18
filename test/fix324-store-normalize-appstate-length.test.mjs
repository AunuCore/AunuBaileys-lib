// fix324-store-normalize-appstate-length.test.mjs — Batch
// 3.0.24 regression tests (group F, store/auth/migration):
// - HB-1004 add. 265: normalizeAppStateSyncKeys read
//   raw.length repeatedly — a length getter answering 16 to
//   the cap check and 20 to the loop produced normalized
//   creds violating their own 16-key cap (refused at save),
//   and a non-number length silently normalized to an empty
//   list. The length is now snapshotted once and judged as
//   a count.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { normalizeCredentials } from '../dist/esm/kernel/session/creds.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'

const hasCode = (code) => (err) => err && err.code === code

const validRaw = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net' }
	}
}

const syncKey = (index) => ({
	keyId: Buffer.from([index]).toString('base64'),
	keyData: Buffer.from(Array.from({ length: 32 }, (_, i) => (index + i * 7) & 0xff)).toString('base64')
})

test('HB-1004 add.265: a length getter flipping past the cap cannot smuggle extra sync keys', () => {
	const entries = Array.from({ length: 20 }, (_, index) => syncKey(index + 1))
	let lengthReads = 0
	const flipping = new Proxy(entries, {
		get(target, property, receiver) {
			if (property === 'length') {
				lengthReads += 1
				return lengthReads === 1 ? 16 : 20
			}

			return Reflect.get(target, property, receiver)
		}
	})
	const creds = normalizeCredentials({ ...validRaw(), appStateSyncKeys: flipping })
	assert.equal(creds.appStateSyncKeys.length, 16, 'the snapshotted count bounds the loop')
	// The normalized creds must satisfy their own cap on a
	// second pass (the pre-fix output was refused here).
	const again = normalizeCredentials({ ...validRaw(), appStateSyncKeys: creds.appStateSyncKeys })
	assert.equal(again.appStateSyncKeys.length, 16)
})

test('HB-1004 add.265: a non-number length refuses as bad-credentials instead of normalizing to empty', () => {
	const lying = new Proxy([syncKey(1)], {
		get(target, property, receiver) {
			if (property === 'length') return 'x'
			return Reflect.get(target, property, receiver)
		}
	})
	assert.throws(() => normalizeCredentials({ ...validRaw(), appStateSyncKeys: lying }), hasCode('session/bad-credentials'))
})

test('HB-1004 add.265: an honest over-cap list still refuses; an honest list still normalizes', () => {
	const overCap = Array.from({ length: 17 }, (_, index) => syncKey(index + 1))
	assert.throws(() => normalizeCredentials({ ...validRaw(), appStateSyncKeys: overCap }), hasCode('session/bad-credentials'))
	const creds = normalizeCredentials({ ...validRaw(), appStateSyncKeys: [syncKey(1), syncKey(2)] })
	assert.equal(creds.appStateSyncKeys.length, 2)
})
