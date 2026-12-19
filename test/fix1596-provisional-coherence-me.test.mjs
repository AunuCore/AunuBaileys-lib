// fix1596-provisional-coherence-me.test.mjs — batch 3.0.32 item 28
// HB-974 addendum 85: `registered` was judged from `me` alone,
// so a provisional set (me + pairingCode, HB-611) that lost its
// pairingEphemeralKeyPair passed coherence and wedged the
// client in awaiting-code with a finish that can never run.

import assert from 'node:assert/strict'
import test from 'node:test'

import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { normalizeCredentials, snapshotCredentials } from '../dist/esm/kernel/session/creds.js'

const hasCode = (code) => (err) => err && err.code === code
const SELF = '628111222333@s.whatsapp.net'

const rawBase = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 1234
	}
}

test('HB-974 add. 85: me + pairingCode without ephemeral refuses at both creds boundaries', () => {
	const raw = { ...rawBase(), me: { id: SELF }, pairingCode: 'ABCD2345' }
	assert.throws(() => normalizeCredentials(raw), hasCode('session/bad-credentials'))

	const creds = normalizeCredentials(rawBase())
	creds.me = { id: SELF }
	creds.pairingCode = 'ABCD2345'
	assert.throws(() => snapshotCredentials(creds), hasCode('session/bad-credentials'))
})

test('HB-974 add. 85: a complete provisional set beside me still normalizes', () => {
	const ephemeral = generateX25519KeyPair()
	const raw = {
		...rawBase(),
		me: { id: SELF },
		pairingCode: 'ABCD2345',
		pairingEphemeralKeyPair: { public: ephemeral.publicKey, private: ephemeral.privateKey }
	}
	const creds = normalizeCredentials(raw)
	assert.equal(creds.pairingCode, 'ABCD2345')
	assert.ok(creds.pairingEphemeralKeyPair)
})

test('HB-974 add. 85: a registered identity with no markers is untouched', () => {
	const creds = normalizeCredentials({ ...rawBase(), me: { id: SELF } })
	assert.equal(creds.me.id, SELF)
	assert.equal(creds.pairingCode, undefined)
})
