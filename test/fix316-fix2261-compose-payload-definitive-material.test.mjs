// fix2261 (HB-1035 addendum 64): lawful credentials beside a
// definitive refusal field — creds/me/registration/
// signedPreKey/identityKey records or their key/signature
// bytes — composed a full login/registration payload over
// material declared failed. It now refuses with
// session/bad-credentials, like the error-only credentials.

import assert from 'node:assert/strict'
import test from 'node:test'

import { composeClientPayload } from '../dist/esm/client/payload.js'
import { KernelError } from '../dist/esm/kernel/errors.js'

const isBadCredentials = (err) => err instanceof KernelError && err.code === 'session/bad-credentials'
const withFields = (value, fields) => Object.assign(value, fields)

const loginCreds = () => ({ me: { id: '628111000001:3@s.whatsapp.net' } })
const registrationCreds = () => ({
	registrationId: 4242,
	identityKey: { publicKey: Buffer.alloc(32, 7), privateKey: Buffer.alloc(32, 8) }
})
const registration = () => ({
	signedPreKey: { keyId: 9, publicKey: Buffer.alloc(32, 9), signature: Buffer.alloc(64, 3) }
})

test('fix2261 control: lawful login and registration material composes', () => {
	const login = composeClientPayload(loginCreds(), {})
	assert.equal(login.username, 628111000001)
	assert.equal(login.device, 3)
	const reg = composeClientPayload(registrationCreds(), {}, registration())
	assert.deepEqual([...reg.devicePairingData.eRegid], [0, 0, 16, 146])
	assert.equal(reg.devicePairingData.eSkeySig.length, 64)
	// Legacy no-data fields stay lawful in this domain.
	const legacy = composeClientPayload(withFields(loginCreds(), { error: 0 }), {})
	assert.equal(legacy.username, 628111000001)
	const legacyBytes = registration()
	legacyBytes.signedPreKey.signature = withFields(Buffer.alloc(64, 3), { error: [] })
	assert.equal(composeClientPayload(registrationCreds(), {}, legacyBytes).devicePairingData.eSkeySig.length, 64)
})

for (const [label, compose] of [
	['creds error', () => composeClientPayload(withFields(loginCreds(), { error: 'refused' }), {})],
	['me acknowledged-false', () => composeClientPayload({ me: { id: '628111000001:3@s.whatsapp.net', acknowledged: false } }, {})],
	['registration error', () => composeClientPayload(registrationCreds(), {}, withFields(registration(), { error: 'refused' }))],
	['signedPreKey error', () => {
		const reg = registration()
		reg.signedPreKey = { ...reg.signedPreKey, error: 'refused' }
		return composeClientPayload(registrationCreds(), {}, reg)
	}],
	['identityKey acknowledged-false', () => {
		const creds = registrationCreds()
		creds.identityKey = { ...creds.identityKey, acknowledged: false }
		return composeClientPayload(creds, {}, registration())
	}],
	['identity public bytes error', () => {
		const creds = registrationCreds()
		creds.identityKey.publicKey = withFields(Buffer.alloc(32, 7), { error: 'refused' })
		return composeClientPayload(creds, {}, registration())
	}],
	['signedPreKey signature bytes acknowledged-false', () => {
		const reg = registration()
		reg.signedPreKey.signature = withFields(Buffer.alloc(64, 3), { acknowledged: false })
		return composeClientPayload(registrationCreds(), {}, reg)
	}],
	['error-only credentials contrast', () => composeClientPayload({ error: 'refused' }, {})]
]) {
	test(`fix2261: ${label} refuses composition`, () => {
		assert.throws(compose, isBadCredentials)
	})
}
