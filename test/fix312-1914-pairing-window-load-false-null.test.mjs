// fix1914 (HB-1015 addendum 73): restorePairingWindow read a
// false/null loadPairingWindow() answer as absent, refunding the
// full pairing budget after a restart. A false/null answer now
// refuses creds-load-failed before any transport is built;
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
	test(`fix1914: a loadPairingWindow() answer of ${String(answer)} refuses creds-load-failed, no transport`, async () => {
		await withKeepalive(async () => {
			const { client, factoryCalls } = makeClient({
				initialCreds: registeredRaw(),
				credsStore: {
					load: async () => undefined,
					save: async () => {},
					loadPairingWindow: async () => answer
				}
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

test('fix1914 control: an undefined loadPairingWindow() answer stays absent and proceeds', async () => {
	await withKeepalive(async () => {
		const { client, factoryCalls } = makeClient({
			initialCreds: registeredRaw(),
			credsStore: {
				load: async () => undefined,
				save: async () => {},
				loadPairingWindow: async () => undefined
			}
		})
		try {
			await assert.rejects(client.connect(), (err) => err.code !== 'session/creds-load-failed')
			assert.ok(factoryCalls() >= 1, 'the absent-window path reached the transport factory')
		} finally {
			await client.end().catch(() => {})
		}
	})
})
