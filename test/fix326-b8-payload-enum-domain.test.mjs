// fix326-b8-payload-enum-domain.test.mjs — HB-982 addendum
// 147 (batch 3.0.26 item 60): the client payload's enum
// fields accepted the whole uint32 range — webSubPlatform
// 999 composed straight onto the wire. Each enum field now
// refuses values outside its recorded wire domain at the
// composition boundary. Fails when the fix is neutralized
// (toggle-verified).

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { composeClientPayload } from '../dist/esm/client/index.js'
import { generateX25519KeyPair, normalizeCredentials } from '../dist/esm/kernel/session/index.js'

const registeredCreds = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return normalizeCredentials({
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '628222@s.whatsapp.net', name: 'Rig User' }
	})
}

const isBadOptions = (error) => error?.code === 'session/bad-client-payload-options'

test('HB-982 add.147: webSubPlatform 999 is refused at composition', () => {
	assert.throws(() => composeClientPayload(registeredCreds(), { webSubPlatform: 999 }), isBadOptions)
})

test('HB-982 add.147: every enum field refuses out-of-domain codes', () => {
	const creds = registeredCreds()
	assert.throws(() => composeClientPayload(creds, { platform: 999 }), isBadOptions)
	assert.throws(() => composeClientPayload(creds, { releaseChannel: 99 }), isBadOptions)
	assert.throws(() => composeClientPayload(creds, { connectType: 999 }), isBadOptions)
	assert.throws(() => composeClientPayload(creds, { connectReason: 999 }), isBadOptions)
	assert.throws(() => composeClientPayload(creds, { devicePropsPlatformType: 999 }), isBadOptions)
})

test('HB-982 add.147 control: recorded codes compose verbatim', () => {
	const payload = composeClientPayload(registeredCreds(), {
		platform: 14,
		releaseChannel: 1,
		webSubPlatform: 3,
		connectType: 1,
		connectReason: 1
	})
	assert.equal(payload.userAgent.platform, 14)
	assert.equal(payload.userAgent.releaseChannel, 1)
	assert.equal(payload.webInfo.webSubPlatform, 3)
	assert.equal(payload.connectType, 1)
	assert.equal(payload.connectReason, 1)
})
