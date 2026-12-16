// fix325-coord4-me-null.test.mjs — batch 3.0.25
// COORD4 item 304 (HB-975 addendum 70).
//
// Two secondary boundaries read a present-but-null `me`
// as absent: the store-load rebuild dropped it into a
// silent re-pairing, and the payload composer emitted a
// registration payload. Only `undefined` is absent; a
// present null/falsy me takes the creds verdict.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { composeClientPayload } from '../dist/esm/client/payload.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { generateX25519KeyPair, normalizeCredentials } from '../dist/esm/kernel/session/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const isCode = (code) => (err) => err instanceof KernelError && err.code === code

const baseCreds = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return normalizeCredentials({
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242
	})
}

const registrationMaterial = () => {
	const signed = generateX25519KeyPair()
	return {
		signedPreKey: {
			keyId: 1,
			publicKey: signed.publicKey,
			signature: Buffer.alloc(64, 3)
		}
	}
}

test('item 304 / HB-975 add. 70: composeClientPayload refuses a present null me', () => {
	const creds = baseCreds()
	assert.throws(() => composeClientPayload({ ...creds, me: null }, {}, registrationMaterial()), isCode('session/bad-credentials'))
	assert.throws(() => composeClientPayload({ ...creds, me: 0 }, {}, registrationMaterial()), isCode('session/bad-credentials'))
})

test('item 304 control: an absent me still composes a registration payload', () => {
	const payload = composeClientPayload(baseCreds(), {}, registrationMaterial())
	assert.ok(payload.devicePairingData, 'the registration payload carries pairing data')
})

test('item 304 / HB-975 add. 70: a stored null me refuses the load instead of re-pairing silently', async () => {
	const rig = await startFakeServer({ script: () => undefined })
	const stored = { ...baseCreds(), me: null }
	const store = {
		load: async () => stored,
		save: async () => {},
		clear: async () => {}
	}
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		credsStore: store,
		reconnect: { enabled: false }
	})
	try {
		await assert.rejects(() => client.connect(), isCode('session/bad-credentials'))
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
