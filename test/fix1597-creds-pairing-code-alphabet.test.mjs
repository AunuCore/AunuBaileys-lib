// fix1597-creds-pairing-code-alphabet.test.mjs — batch 3.0.32 item 29
// HB-906 addendum 2: the creds boundary judged pairingCode by
// non-empty/cap/control-charset only, so a code spelled with
// symbols outside the Crockford alphabet the server decodes
// (OOOOOOOO) persisted as a provisional set that can never
// finish.

import assert from 'node:assert/strict'
import test from 'node:test'

import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { normalizeCredentials, snapshotCredentials } from '../dist/esm/kernel/session/creds.js'

const hasCode = (code) => (err) => err && err.code === code

const rawBase = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	const ephemeral = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 1234,
		pairingEphemeralKeyPair: { public: ephemeral.publicKey, private: ephemeral.privateKey }
	}
}

test('HB-906 add. 2: excluded symbols refuse at normalize and snapshot', () => {
	for (const code of ['OOOOOOOO', 'IIIIIIII', 'UUUUUUUU', '00000000', 'ABCD234O']) {
		assert.throws(() => normalizeCredentials({ ...rawBase(), pairingCode: code }), hasCode('session/bad-credentials'), code)
		const creds = normalizeCredentials({ ...rawBase(), pairingCode: 'ABCD2345' })
		creds.pairingCode = code
		assert.throws(() => snapshotCredentials(creds), hasCode('session/bad-credentials'), code)
	}
})

test('HB-906 add. 2: alphabet spellings (either case) still normalize', () => {
	for (const code of ['ABCD2345', 'abcd2345', '12345678', 'ZZZZZZZZ']) {
		const creds = normalizeCredentials({ ...rawBase(), pairingCode: code })
		assert.equal(creds.pairingCode, code)
	}
})
