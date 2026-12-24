// fix2379 (HB-729 addendum 64): a lawful snapshot carrying a
// definitive field on the record, me, a pair or its bytes
// still compared same. It now compares equal to nothing.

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
	a.advSecretKey = Buffer.alloc(32, 5)
	b.advSecretKey = a.advSecretKey
	return [a, b]
}
const refusedBytes = (value) => {
	const answer = Buffer.from(value)
	answer.error = 'read failed'
	return answer
}

test('fix2379: definitive snapshot record or me compares false', () => {
	const [a, b] = pair()
	assert.equal(sameCredentialsSnapshot(a, b), true)
	assert.equal(sameCredentialsSnapshot({ ...a, acknowledged: false }, b), false)
	assert.equal(sameCredentialsSnapshot(a, { ...b, error: 'read failed' }), false)
	assert.equal(sameCredentialsSnapshot({ ...a, me: { ...a.me, acknowledged: false } }, b), false)
})

test('fix2379: definitive pair record or key bytes compare false', () => {
	const [a, b] = pair()
	assert.equal(sameCredentialsSnapshot({ ...a, identityKey: { ...a.identityKey, error: 'read failed' } }, b), false)
	assert.equal(
		sameCredentialsSnapshot({ ...a, noiseKey: { ...a.noiseKey, privateKey: refusedBytes(a.noiseKey.privateKey) } }, b),
		false
	)
	const ephemeral = generateX25519KeyPair()
	const withEphemeral = { ...a, pairingEphemeralKeyPair: { ...ephemeral, acknowledged: false } }
	assert.equal(sameCredentialsSnapshot(withEphemeral, { ...b, pairingEphemeralKeyPair: ephemeral }), false)
})

test('fix2379: definitive byte fields compare false', () => {
	const [a, b] = pair()
	assert.equal(sameCredentialsSnapshot({ ...a, advSecretKey: refusedBytes(a.advSecretKey) }, b), false)
})

test('fix2379 control: legacy no-data fields stay lawful in this domain', () => {
	const [a, b] = pair()
	assert.equal(sameCredentialsSnapshot({ ...a, error: 0 }, b), true)
	assert.equal(sameCredentialsSnapshot({ ...a, error: [] }, b), true)
})

test('fix2379 contrast: error-only snapshot compares false', () => {
	const [, b] = pair()
	assert.equal(sameCredentialsSnapshot({ error: 'read failed' }, b), false)
})
