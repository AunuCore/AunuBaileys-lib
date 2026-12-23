// fix1913 (HB-1015 addendum 72): loadCredsOnce read a false/null
// credsStore.load() answer as unregistered and minted a fresh
// identity over a healthy stored account. A false/null answer
// now refuses creds-load-failed before any transport is built;
// undefined stays absent. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'

const withKeepalive = async (body) => {
	const keepalive = setInterval(() => {}, 500)
	try {
		await body()
	} finally {
		clearInterval(keepalive)
	}
}

const registeredRaw = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net', name: 'Rig User' }
	}
}

const makeClient = (extra) => {
	const rootPair = generateX25519KeyPair()
	let factoryCalls = 0
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rootPair.publicKey,
		certRootSerial: 0,
		transportFactory: () => {
			factoryCalls += 1
			throw new Error('transport factory reached')
		},
		reconnect: { enabled: false },
		...extra
	})
	return { client, factoryCalls: () => factoryCalls }
}

for (const answer of [false, null]) {
	test(`fix1913: a load() answer of ${String(answer)} refuses creds-load-failed, no transport`, async () => {
		await withKeepalive(async () => {
			const { client, factoryCalls } = makeClient({
				credsStore: { load: async () => answer, save: async () => {} }
			})
			try {
				await assert.rejects(client.connect(), (err) => err.code === 'session/creds-load-failed')
				assert.equal(factoryCalls(), 0, 'the transport was never built')
			} finally {
				await client.end().catch(() => {})
			}
		})
	})
}

test('fix1913 control: an undefined load() answer stays absent and proceeds to transport', async () => {
	await withKeepalive(async () => {
		const { client, factoryCalls } = makeClient({
			credsStore: { load: async () => undefined, save: async () => {} }
		})
		try {
			await assert.rejects(client.connect(), (err) => err.code !== 'session/creds-load-failed')
			assert.ok(factoryCalls() >= 1, 'the fresh-identity path reached the transport factory')
		} finally {
			await client.end().catch(() => {})
		}
	})
})
