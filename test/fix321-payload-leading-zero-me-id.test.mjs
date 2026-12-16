// fix321-payload-leading-zero-me-id.test.mjs — HB-1027 add. 7.
// composeClientPayload accepted me.id '00123@...' (username 123)
// while normalizeCredentials refused the same raw identity.

import assert from 'node:assert/strict'
import test from 'node:test'

import { composeClientPayload } from '../dist/esm/client/index.js'
import { generateX25519KeyPair, normalizeCredentials } from '../dist/esm/kernel/session/index.js'

const credsWith = (meId) => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { publicKey: identity.publicKey, privateKey: identity.privateKey },
		noiseKey: { publicKey: noise.publicKey, privateKey: noise.privateKey },
		registrationId: 4242,
		me: { id: meId, name: 'Rig User' }
	}
}

test('HB-1027 add. 7: a leading-zero me.id is refused at the payload boundary', () => {
	assert.throws(
		() => composeClientPayload(credsWith('00123@s.whatsapp.net')),
		(err) => err && err.code === 'session/bad-credentials'
	)
	// The creds boundary verdict on the same identity, for parity.
	// HB-795 add. 43 (3.0.22): one credsWith() result supplies
	// both halves of each pair — separate calls would mix pairs
	// and mask the leading-zero verdict behind pair consistency.
	const raw = credsWith('00123@s.whatsapp.net')
	assert.throws(
		() =>
			normalizeCredentials({
				identityKey: { public: raw.identityKey.publicKey, private: raw.identityKey.privateKey },
				noiseKey: { public: raw.noiseKey.publicKey, private: raw.noiseKey.privateKey },
				registrationId: 4242,
				me: { id: '00123@s.whatsapp.net' }
			}),
		(err) => err && err.code === 'session/bad-credentials'
	)
})

test('HB-1027 add. 7 control: canonical me.id composes', () => {
	const payload = composeClientPayload(credsWith('628123@s.whatsapp.net'))
	assert.equal(payload.username, 628123)
})
