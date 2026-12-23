// fix2009 (HB-1015 addendum 92): loadCredsOnce judged only
// false/null, so a creds store answering a falsy primitive
// (0, '', NaN) read as absent and minted a fresh identity
// over a healthy stored account. Every non-object answer
// now refuses session/creds-load-failed before any
// transport is built; undefined stays absent and an object
// answer reaches credential normalization. Fully offline.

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

const ACK_CASES = [
	['zero', 0],
	['empty-string', ''],
	['err-string', 'ERR'],
	['true', true],
	['nan', Number.NaN],
	['array', []],
	['false', false],
	['null', null]
]

for (const [label, answer] of ACK_CASES) {
	test(`fix2009: a load() answer of ${label} refuses creds-load-failed, no transport, no mint`, async () => {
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

test('fix2009 control: an undefined load() answer stays absent and proceeds to transport', async () => {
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

test('fix2009 control: an object load() answer reaches normalization, not the load verdict', async () => {
	await withKeepalive(async () => {
		const { client, factoryCalls } = makeClient({
			credsStore: { load: async () => ({}), save: async () => {} }
		})
		try {
			await assert.rejects(client.connect(), (err) => err.code === 'session/bad-credentials')
			assert.equal(factoryCalls(), 0)
		} finally {
			await client.end().catch(() => {})
		}
	})
})
