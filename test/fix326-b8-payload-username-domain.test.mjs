// fix326-b8-payload-username-domain.test.mjs — HB-974
// addendum 60 (batch 3.0.26 item 61): the login payload
// derived its username from any digit user part — a LID
// me.id donated its LID digits as the phone username,
// device :0 composed as a companion device, and phone
// users outside the 6–15 digit non-zero-led shape (0@, 5@)
// composed usernames no server accepts. Composition now
// refuses all three with bad-credentials. Fails when the
// fix is neutralized (toggle-verified).

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { composeClientPayload } from '../dist/esm/client/index.js'
import { generateX25519KeyPair, normalizeCredentials } from '../dist/esm/kernel/session/index.js'

const credsWithMe = (meId) => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	const creds = normalizeCredentials({
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '628222@s.whatsapp.net', name: 'Rig User' }
	})
	creds.me = { id: meId, name: 'Rig User' }
	return creds
}

const isBadCredentials = (error) => error?.code === 'session/bad-credentials'

test('HB-974 add.60: a LID me.id cannot donate its digits as the username', () => {
	assert.throws(() => composeClientPayload(credsWithMe('999888@lid')), isBadCredentials)
	assert.throws(() => composeClientPayload(credsWithMe('999888@hosted.lid')), isBadCredentials)
})

test('HB-974 add.60: device :0 is refused for a companion payload', () => {
	assert.throws(() => composeClientPayload(credsWithMe('628222:0@s.whatsapp.net')), isBadCredentials)
})

test('HB-974 add.60: phone users outside 6-15 non-zero-led digits are refused', () => {
	assert.throws(() => composeClientPayload(credsWithMe('0@s.whatsapp.net')), isBadCredentials)
	assert.throws(() => composeClientPayload(credsWithMe('5@s.whatsapp.net')), isBadCredentials)
	assert.throws(() => composeClientPayload(credsWithMe('12345@s.whatsapp.net')), isBadCredentials)
})

test('HB-974 add.60 control: a phone identity composes username and device', () => {
	const payload = composeClientPayload(credsWithMe('628222:5@s.whatsapp.net'))
	assert.equal(payload.username, 628222)
	assert.equal(payload.device, 5)
	const hosted = composeClientPayload(credsWithMe('628222@hosted'))
	assert.equal(hosted.username, 628222)
})
