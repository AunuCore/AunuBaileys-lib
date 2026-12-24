// fix2513 (HB-729 addendum 65): a lawful snapshot whose
// appStateSyncKeys array or an entry in it carried a
// definitive errors field still compared same (fix2379
// judged acknowledged/error only). The definitive
// judgement now covers errors, so the array and its
// entries compare equal to nothing, like the error-only
// contrast. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { generateX25519KeyPair, normalizeCredentials, sameCredentialsSnapshot } from '../dist/esm/kernel/session/index.js'

const creds = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return normalizeCredentials({
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '628111@s.whatsapp.net', name: 'Rig User' }
	})
}

const pair = () => {
	const a = creds()
	const b = creds()
	b.identityKey = a.identityKey
	b.noiseKey = a.noiseKey
	const entry = { keyId: 'key-1', keyData: 'a2V5', fingerprint: 'fp-1', timestamp: 1000 }
	a.appStateSyncKeys = [entry]
	b.appStateSyncKeys = [{ ...entry }]
	return [a, b]
}

const withErrors = (value) => Object.assign(value, { errors: [{ message: 'read failed' }] })

test('fix2513 control: identical app-state keys compare same', () => {
	const [a, b] = pair()
	assert.equal(sameCredentialsSnapshot(a, b), true)
	// Legacy no-data fields stay lawful in this domain.
	assert.equal(sameCredentialsSnapshot({ ...a, appStateSyncKeys: Object.assign([...a.appStateSyncKeys], { errors: [] }) }, b), true)
})

test('fix2513: definitive errors on the appStateSyncKeys array compares false', () => {
	const [a, b] = pair()
	assert.equal(sameCredentialsSnapshot({ ...a, appStateSyncKeys: withErrors([...a.appStateSyncKeys]) }, b), false)
	assert.equal(sameCredentialsSnapshot(a, { ...b, appStateSyncKeys: withErrors([...b.appStateSyncKeys]) }), false)
})

test('fix2513: definitive errors on an appStateSyncKeys entry compares false', () => {
	const [a, b] = pair()
	assert.equal(
		sameCredentialsSnapshot({ ...a, appStateSyncKeys: [withErrors({ ...a.appStateSyncKeys[0] })] }, b),
		false
	)
	assert.equal(
		sameCredentialsSnapshot(a, { ...b, appStateSyncKeys: [withErrors({ ...b.appStateSyncKeys[0] })] }),
		false
	)
})

test('fix2513 contrast: error-only snapshot compares false', () => {
	const [, b] = pair()
	assert.equal(sameCredentialsSnapshot({ error: 'read failed' }, b), false)
	assert.equal(sameCredentialsSnapshot({ errors: [{ message: 'read failed' }] }, b), false)
})
