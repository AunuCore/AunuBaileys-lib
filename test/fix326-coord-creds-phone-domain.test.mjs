// fix326-coord-creds-phone-domain.test.mjs — batch 3.0.26
// Item 61 (HB-974 addendum 60), creds-boundary facet: the
// payload boundary refuses impossible usernames, and the
// creds load boundary binds a phone-domain me.id user to
// the 6-15 digit non-zero-led phone shape, so `0@…`/`5@…`
// refuse as bad-credentials at load instead of composing
// usernames 0 and 5. LID-domain identities keep loading.

import assert from 'node:assert/strict'
import test from 'node:test'

import { normalizeCredentials } from '../dist/esm/kernel/session/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const identity = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
const noise = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
const pair = (kp) => ({
	private: Buffer.from(kp.privateKey).toString('base64'),
	public: Buffer.from(kp.publicKey.slice(1)).toString('base64')
})

const rawCreds = (meId) => ({
	identityKey: pair(identity),
	noiseKey: pair(noise),
	registrationId: 42,
	me: { id: meId }
})

const codeOf = (fn) => {
	try {
		fn()
		return 'NO-THROW'
	} catch (err) {
		return err && typeof err.code === 'string' ? err.code : `RAW:${String(err)}`
	}
}

test('item 61: phone-domain me.id outside the phone shape refuses at the creds boundary', () => {
	for (const bad of ['0@s.whatsapp.net', '5@s.whatsapp.net', '12345@s.whatsapp.net', '0123456@s.whatsapp.net', '1234567890123456@s.whatsapp.net', '12345@hosted']) {
		assert.equal(codeOf(() => normalizeCredentials(rawCreds(bad))), 'session/bad-credentials', bad)
	}
})

test('item 61: in-domain phone and LID identities still load', () => {
	for (const good of ['628222@s.whatsapp.net', '628222:3@s.whatsapp.net', '999888@lid', '999888@hosted.lid']) {
		assert.equal(codeOf(() => normalizeCredentials(rawCreds(good))), 'NO-THROW', good)
	}
})
