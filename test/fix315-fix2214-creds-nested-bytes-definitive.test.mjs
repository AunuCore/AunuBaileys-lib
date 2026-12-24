// fix2214 (HB-729 addendum 61): nested credential material
// carrying a definitive refusal field — key-material
// bytes, blob bytes, the appStateSyncKeys array — was
// normalized and snapshotted as lawful material, though
// the closed-key records around it refuse such fields. It
// now refuses at the one normalization boundary and at
// snapshot, like the error-only record already did.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { normalizeCredentials, normalizeKeyMaterial, snapshotCredentials } from '../dist/esm/kernel/session/creds.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'

const isCode = (code) => (err) => err instanceof KernelError && err.code === code
const bytesWith = (bytes, fields) => Object.assign(Buffer.from(bytes), fields)
const secretBytes = () => Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1))

const syncKeyRecord = () => ({
	keyId: Buffer.from([1, 2, 3]).toString('base64'),
	keyData: secretBytes().toString('base64')
})

const validRaw = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net' },
		advSecretKey: secretBytes(),
		accountDetails: Buffer.from([9, 8, 7, 6]),
		appStateSyncKeys: [syncKeyRecord()]
	}
}

test('fix2214 control: lawful credentials normalize and snapshot', () => {
	const raw = validRaw()
	raw.identityKey = { ...raw.identityKey, public: bytesWith(raw.identityKey.public, { error: '' }) }
	raw.advSecretKey = bytesWith(raw.advSecretKey, { error: null })
	raw.appStateSyncKeys = Object.assign(raw.appStateSyncKeys, { acknowledged: true })
	const creds = normalizeCredentials(raw)
	assert.equal(creds.registrationId, 4242)
	assert.equal(creds.appStateSyncKeys.length, 1)
	const snap = snapshotCredentials(creds)
	assert.equal(snap.registrationId, 4242)
	assert.equal(snap.appStateSyncKeys.length, 1)
})

for (const [label, mutate, code] of [
	['identity public bytes error', (raw) => { raw.identityKey = { ...raw.identityKey, public: bytesWith(raw.identityKey.public, { error: 'refused' }) } }, 'session/bad-key-material'],
	['adv secret bytes acknowledged-false', (raw) => { raw.advSecretKey = bytesWith(raw.advSecretKey, { acknowledged: false }) }, 'session/bad-key-material'],
	['accountDetails bytes error', (raw) => { raw.accountDetails = bytesWith(raw.accountDetails, { error: 'refused' }) }, 'session/bad-credentials'],
	['appStateSyncKeys array error', (raw) => { raw.appStateSyncKeys = Object.assign(raw.appStateSyncKeys, { error: 'refused' }) }, 'session/bad-credentials'],
	['appStateSyncKeys array acknowledged-false', (raw) => { raw.appStateSyncKeys = Object.assign(raw.appStateSyncKeys, { acknowledged: false }) }, 'session/bad-credentials']
]) {
	test(`fix2214: normalize refuses ${label}`, () => {
		const raw = validRaw()
		mutate(raw)
		assert.throws(() => normalizeCredentials(raw), isCode(code))
	})
}

test('fix2214: normalizeKeyMaterial refuses definitive bytes directly', () => {
	assert.throws(
		() => normalizeKeyMaterial(bytesWith(secretBytes(), { error: 'refused' }), 32, 'k'),
		isCode('session/bad-key-material')
	)
	assert.equal(normalizeKeyMaterial(bytesWith(secretBytes(), { error: '' }), 32, 'k').length, 32)
})

test('fix2214 contrast: an error-only credentials record refuses normalize', () => {
	assert.throws(() => normalizeCredentials({ error: 'refused' }), isCode('session/bad-credentials'))
})

for (const [label, mutate] of [
	['identity public bytes error', (creds) => { creds.identityKey = { ...creds.identityKey, publicKey: bytesWith(creds.identityKey.publicKey, { error: 'refused' }) } }],
	['adv secret bytes acknowledged-false', (creds) => { creds.advSecretKey = bytesWith(creds.advSecretKey, { acknowledged: false }) }],
	['accountDetails bytes error', (creds) => { creds.accountDetails = bytesWith(creds.accountDetails, { error: 'refused' }) }],
	['appStateSyncKeys array error', (creds) => { creds.appStateSyncKeys = Object.assign([...creds.appStateSyncKeys], { error: 'refused' }) }]
]) {
	test(`fix2214: snapshot refuses ${label}`, () => {
		const creds = normalizeCredentials(validRaw())
		mutate(creds)
		assert.throws(() => snapshotCredentials(creds), isCode('session/bad-credentials'))
	})
}
