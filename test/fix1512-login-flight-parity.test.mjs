// fix1512-login-flight-parity.test.mjs — HB-1035 addendum 53.
//
// Field evidence (diag.17, 19 Dec 2026): syncd 5/5 synced, but
// the server went silent after +17.9s — no dirty, no
// offline_preview, ping unanswered. Byte-compare of the login
// payload against the healthy 2.x flight showed one structural
// difference: the flight always carries
// localeCountryIso31661Alpha2 (its configuration default is
// 'US'), while an unstated v3 country composed none. The
// default now matches the flight; a stated country still wins.
// The companion presence announce also gains an opt-out so a
// host whose flight runs unannounced (markOnlineOnConnect off)
// can match it.

import assert from 'node:assert/strict'
import test from 'node:test'

import { composeClientPayload } from '../dist/esm/client/payload.js'
import { createClient } from '../dist/esm/client/client.js'

const creds = {
	registrationId: 1234,
	identityKey: { publicKey: new Uint8Array(32).fill(7), privateKey: new Uint8Array(32).fill(9) },
	signedPreKey: { keyId: 1, publicKey: new Uint8Array(32).fill(3), privateKey: new Uint8Array(32).fill(4), signature: new Uint8Array(64).fill(5) },
	me: { id: '628111:21@s.whatsapp.net', name: 'Amphira' }
}

test('an unstated country composes the flight-default locale country', () => {
	const payload = composeClientPayload(creds, {})
	assert.equal(payload.userAgent.localeCountryIso31661Alpha2, 'US')
})

test('a stated country still wins over the flight default', () => {
	const payload = composeClientPayload(creds, { countryCode: 'ID' })
	assert.equal(payload.userAgent.localeCountryIso31661Alpha2, 'ID')
})

test('announcePresence refuses a non-boolean at construction', () => {
	assert.throws(() => createClient({ url: 'wss://web.whatsapp.com/ws/chat', announcePresence: 'no' }), /announcePresence must be a boolean/)
})
