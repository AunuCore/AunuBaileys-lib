// ClientPayload composition tests (massive update): golden coverage
// per recorded field — spec/noise-session.md Bagian 6 for the top level
// (username = 1, passive = 2, userAgent = 3, webInfo = 5) and the proto
// inventory (UserAgentData in src/kernel/session/proto.ts) for the
// userAgent subfields (platform = 1, appVersion = 2, mcc = 3, mnc = 4,
// osVersion = 5, manufacturer = 6, device = 7, osBuildNumber = 8) and
// webInfo.webSubPlatform = 1.
//
// The certificate `issuerSerial` field number is recorded verification
// debt in the spec and is deliberately NOT asserted anywhere here: this
// composer neither emits nor depends on it.

import assert from 'node:assert/strict'
import test from 'node:test'

import { composeClientPayload } from '../dist/esm/client/index.js'
import {
	decodeClientPayload,
	encodeClientPayload,
	generateX25519KeyPair,
	normalizeCredentials
} from '../dist/esm/kernel/session/index.js'

const registeredRaw = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345:7@s.whatsapp.net', name: 'Rig User' }
	}
}

test('payload: golden composition covers every recorded field and round-trips byte-exact in shape', () => {
	const creds = normalizeCredentials(registeredRaw())
	const payload = composeClientPayload(creds, {
		passive: true,
		platform: 1,
		appVersion: { primary: 2, secondary: 3000, tertiary: 101, quaternary: 7 },
		mcc: '510',
		mnc: '10',
		osVersion: '14.2',
		manufacturer: 'RigMaker',
		device: 'RigPhone',
		osBuildNumber: 'UP1A.231005.007',
		webSubPlatform: 2
	})

	// Per-field golden assertions against the recorded composition.
	assert.equal(payload.username, 6212345)
	assert.equal(payload.passive, true)
	assert.equal(payload.userAgent.platform, 1)
	assert.deepEqual(payload.userAgent.appVersion, { primary: 2, secondary: 3000, tertiary: 101, quaternary: 7 })
	assert.equal(payload.userAgent.mcc, '510')
	assert.equal(payload.userAgent.mnc, '10')
	assert.equal(payload.userAgent.osVersion, '14.2')
	assert.equal(payload.userAgent.manufacturer, 'RigMaker')
	assert.equal(payload.userAgent.device, 'RigPhone')
	assert.equal(payload.userAgent.osBuildNumber, 'UP1A.231005.007')
	assert.equal(payload.webInfo.webSubPlatform, 2)

	// The encoded wire form decodes back to exactly the same payload:
	// every composed field survives at its recorded field number.
	const roundTripped = decodeClientPayload(encodeClientPayload(payload))
	assert.deepEqual(roundTripped, payload)
})

test('payload: a single userAgent option composes over the wire defaults (HB-715)', () => {
	const creds = normalizeCredentials(registeredRaw())
	const payload = composeClientPayload(creds, { device: 'RigPhone' })
	// HB-715: the userAgent is always composed with the recorded wire
	// defaults; a caller option overrides exactly its own field.
	assert.deepEqual(payload.userAgent, {
		platform: 14,
		appVersion: { primary: 2, secondary: 3000, tertiary: 1056665813 },
		mcc: '000',
		mnc: '000',
		osVersion: '0.1',
		device: 'RigPhone',
		osBuildNumber: '0.1',
		releaseChannel: 0,
		localeLanguageIso6391: 'en',
		// HB-1035 addendum 53: the locale country defaults to 'US'.
		localeCountryIso31661Alpha2: 'US'
	})
	// HB-1035 addendum 14: full-sync default declares WIN_HYBRID (3).
	assert.deepEqual(payload.webInfo, { webSubPlatform: 0 }, 'WEB_BROWSER default (HB-1035 add. 21)')
	const roundTripped = decodeClientPayload(encodeClientPayload(payload))
	assert.deepEqual(roundTripped, payload)
})

test('payload: guards stay structured — null options, null appVersion, mistyped fields', () => {
	const creds = normalizeCredentials(registeredRaw())

	// HB-975 addendum 29: a present null options value is
	// refused; only an omitted one defaults.
	assert.throws(
		() => composeClientPayload(creds, null),
		(err) => err.name === 'SessionError' && err.code === 'session/bad-client-payload-options'
	)
	const fromNull = composeClientPayload(creds)
	// HB-715: registered credentials default to a login payload
	// (passive true) and always carry the default userAgent.
	assert.equal(fromNull.passive, true)
	assert.deepEqual(fromNull.userAgent.appVersion, { primary: 2, secondary: 3000, tertiary: 1056665813 })

	assert.throws(
		() => composeClientPayload(creds, { appVersion: null }),
		(err) => err.name === 'SessionError' && err.code === 'session/bad-client-payload-options'
	)
	assert.throws(
		() => composeClientPayload(creds, { appVersion: { primary: -1, secondary: 0, tertiary: 0 } }),
		(err) => err.code === 'session/bad-client-payload-options'
	)
	assert.throws(
		() => composeClientPayload(creds, { mcc: 510 }),
		(err) => err.code === 'session/bad-client-payload-options'
	)
	assert.throws(
		() => composeClientPayload(creds, { device: { model: 'x' } }),
		(err) => err.code === 'session/bad-client-payload-options'
	)
	assert.throws(
		() => composeClientPayload(creds, { platform: 1.5 }),
		(err) => err.code === 'session/bad-client-payload-options'
	)
})
