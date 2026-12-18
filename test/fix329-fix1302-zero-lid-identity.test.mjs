// fix329-fix1302 — batch 3.0.29 item 35 (HB-974 addendum 76):
// normalizeCredentials accepted '0@lid' as a registered
// identity while the phone-domain zero ('0@s.whatsapp.net')
// was refused — the zero sentinel is no account in either
// domain, and a ghost LID rode into the identity map as this
// account. The LID arm now takes the same non-zero segment.

import assert from 'node:assert/strict'
import test from 'node:test'

import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { normalizeCredentials } from '../dist/esm/kernel/session/creds.js'

const credsWithMe = (meId) => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: meId }
	}
}

const isBadCredentials = (err) => err?.code === 'session/bad-credentials'

test('fix1302: the zero LID sentinel refuses like the zero phone user', () => {
	assert.throws(() => normalizeCredentials(credsWithMe('0@lid')), isBadCredentials)
	assert.throws(() => normalizeCredentials(credsWithMe('0@hosted.lid')), isBadCredentials)
	assert.throws(() => normalizeCredentials(credsWithMe('0@s.whatsapp.net')), isBadCredentials)
})

test('fix1302 control: real LID and phone identities still normalize', () => {
	assert.equal(normalizeCredentials(credsWithMe('5@lid')).me.id, '5@lid')
	assert.equal(normalizeCredentials(credsWithMe('62123456789@s.whatsapp.net')).me.id, '62123456789@s.whatsapp.net')
	assert.equal(normalizeCredentials(credsWithMe('123456789012345@lid')).me.id, '123456789012345@lid')
})
